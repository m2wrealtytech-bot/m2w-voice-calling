import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import mongoose from 'mongoose';

/**
 * Strip embedded userinfo credentials from any MongoDB connection string in logs or errors.
 */
export function redactMongoUri(value = '') {
  return String(value || '')
    .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@/gi, (match) => {
      const scheme = match.toLowerCase().startsWith('mongodb+srv://') ? 'mongodb+srv://' : 'mongodb://';
      return `${scheme}[redacted]@`;
    })
    .trim();
}

/**
 * Extract safe, non-secret metadata from MONGODB_URI for diagnostics UI & health responses.
 */
export function parseMongoTargetSummary(uri = '') {
  const clean = String(uri || '').trim();
  if (!clean) {
    return {
      configured: false,
      scheme: '',
      host: '',
      databaseName: '',
      hasAuth: false
    };
  }
  const scheme = clean.startsWith('mongodb+srv://')
    ? 'mongodb+srv://'
    : clean.startsWith('mongodb://')
      ? 'mongodb://'
      : '';
  try {
    const normalized = clean.replace(/^mongodb\+srv:\/\//i, 'https://').replace(/^mongodb:\/\//i, 'http://');
    const url = new URL(normalized);
    return {
      configured: true,
      scheme,
      host: url.host || '',
      databaseName: url.pathname.replace(/^\//, '') || 'test',
      hasAuth: Boolean(url.username || url.password)
    };
  } catch {
    return {
      configured: true,
      scheme,
      host: '',
      databaseName: '',
      hasAuth: clean.includes('@')
    };
  }
}

export function extractTopologyErrors(err) {
  const details = [];
  const servers = err?.reason?.servers;
  if (servers && typeof servers.entries === 'function') {
    for (const [addr, desc] of servers.entries()) {
      const serverErrMsg = desc?.error?.message || (desc?.error ? String(desc.error) : '');
      if (serverErrMsg) {
        details.push(`${addr}: ${redactMongoUri(serverErrMsg)}`);
      }
    }
  }
  return details;
}

/**
 * Classify real MongoDB failure causes accurately so UI never blames IP whitelisting
 * when authentication, DNS, URI syntax, missing configuration, or timeouts are to blame.
 */
export function classifyMongoError(err, uri = '') {
  if (!String(uri || '').trim()) {
    return {
      category: 'missing_uri',
      summary: 'MONGODB_URI is not configured in server/.env.',
      actionHint: 'Add a valid MONGODB_URI in server/.env to enable MongoDB cloud storage.',
      networkOrWhitelistLikely: false,
      detail: ''
    };
  }

  const rawMsg = redactMongoUri(err?.message || String(err || 'Unable to connect to MongoDB'));
  const topologyDetails = extractTopologyErrors(err);
  const combined = `${err?.name || ''} ${err?.codeName || ''} ${err?.code ?? ''} ${rawMsg} ${topologyDetails.join(' ')}`;

  if (err?.name === 'MongoParseError' || /invalid scheme|invalid connection string|unescaped/i.test(combined)) {
    return {
      category: 'invalid_uri',
      summary: 'MONGODB_URI format is invalid.',
      actionHint: 'Verify MONGODB_URI syntax in server/.env (including URL-encoded special characters in credentials).',
      networkOrWhitelistLikely: false,
      detail: rawMsg
    };
  }

  if (
    err?.code === 18
    || err?.code === 8000
    || /authentication failed|bad auth|auth failed|AuthenticationFailed|sasl/i.test(combined)
  ) {
    return {
      category: 'auth_failed',
      summary: 'MongoDB rejected database authentication credentials.',
      actionHint: 'Check the MongoDB database username, password, authSource, and user permissions in Database Access.',
      networkOrWhitelistLikely: false,
      detail: rawMsg
    };
  }

  if (/enotfound|eservfail|erefus|querySrv|queryTxt|ebadname|getaddrinfo/i.test(combined)) {
    return {
      category: 'dns_failed',
      summary: 'Could not resolve the MongoDB cluster address via DNS.',
      actionHint: 'Verify internet access, local DNS resolution, and the cluster hostname inside MONGODB_URI.',
      networkOrWhitelistLikely: false,
      detail: rawMsg
    };
  }

  if (/tlsv1 alert internal error|ssl alert number 80|alert internal error/i.test(combined)) {
    return {
      category: 'network_or_cluster_blocked',
      summary: 'MongoDB Atlas terminated the TLS handshake before authentication (SSL alert 80).',
      actionHint: 'Confirm this machine\'s current outbound IP address is allowed in MongoDB Atlas → Network Access, and verify the Atlas cluster is active (not paused).',
      networkOrWhitelistLikely: true,
      detail: topologyDetails[0] || rawMsg
    };
  }

  if (/unable to verify|self[- ]signed certificate|cert_|certificate/i.test(combined)) {
    return {
      category: 'tls_certificate_error',
      summary: 'TLS certificate verification failed when connecting to MongoDB.',
      actionHint: 'Check system/Node root CA trust store and TLS parameters in MONGODB_URI.',
      networkOrWhitelistLikely: false,
      detail: topologyDetails[0] || rawMsg
    };
  }

  if (/econnrefused|etimedout|ehostunreach|enetunreach|server selection timed out|timed out/i.test(combined)) {
    return {
      category: 'timeout_or_unreachable',
      summary: 'Connection to MongoDB timed out or was refused on port 27017.',
      actionHint: 'Check firewall or VPN restrictions on outbound port 27017 and confirm the MongoDB cluster is running.',
      networkOrWhitelistLikely: false,
      detail: topologyDetails[0] || rawMsg
    };
  }

  return {
    category: 'connection_error',
    summary: rawMsg.slice(0, 220) || 'Unable to connect to MongoDB.',
    actionHint: 'Check MongoDB cluster status and connection diagnostics in server logs.',
    networkOrWhitelistLikely: false,
    detail: topologyDetails[0] || rawMsg
  };
}

/**
 * Execute an actual database ping, read probe, and optional safe write/read verification
 * rather than trusting URI presence.
 */
export async function pingMongoConnection(
  conn = mongoose.connection,
  { timeoutMs = 4000, readProbe, writeReadProbe } = {}
) {
  if (!conn || conn.readyState !== 1 || !conn.db) {
    return {
      ok: false,
      pingOk: false,
      writeReadOk: false,
      readyState: conn?.readyState ?? 0,
      latencyMs: null,
      databaseName: '',
      error: new Error('Mongoose connection is not in ready state (readyState !== 1).')
    };
  }

  const startedAt = Date.now();
  let timer = null;
  try {
    const pingWork = (async () => {
      const pingResult = await conn.db.admin().command({ ping: 1 });
      if (!pingResult || pingResult.ok !== 1) {
        throw new Error('MongoDB admin ping did not return { ok: 1 }.');
      }
      if (typeof readProbe === 'function') {
        await readProbe();
      }
      if (typeof writeReadProbe === 'function') {
        await writeReadProbe();
      }
      return pingResult;
    })();

    const timeoutWork = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`MongoDB ping timed out after ${timeoutMs}ms`)), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });

    await Promise.race([pingWork, timeoutWork]);
    return {
      ok: true,
      pingOk: true,
      writeReadOk: typeof writeReadProbe === 'function',
      readyState: conn.readyState,
      latencyMs: Date.now() - startedAt,
      databaseName: conn.name || conn.db.databaseName || '',
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      pingOk: false,
      writeReadOk: false,
      readyState: conn?.readyState ?? 0,
      latencyMs: Date.now() - startedAt,
      databaseName: conn?.name || '',
      error: err
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchPublicIp(url, timeoutMs = 1500) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return '';
      return String(await res.text() || '').trim();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return '';
  }
}

function probeShardTcpAndTls({ host, port = 27017, timeoutMs = 2500 }) {
  return new Promise((resolve) => {
    let settled = false;
    let tcpConnected = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    const tcpSocket = net.createConnection({ host, port, family: 4 });
    tcpSocket.setTimeout(timeoutMs);

    tcpSocket.on('timeout', () => {
      tcpSocket.destroy();
      finish({ host, port, tcpConnected, tlsConnected: false, peerCertificatePresent: false, error: `TCP/TLS probe timed out after ${timeoutMs}ms` });
    });

    tcpSocket.on('error', (err) => {
      finish({ host, port, tcpConnected, tlsConnected: false, peerCertificatePresent: false, error: err?.message || 'TCP connection error' });
    });

    tcpSocket.on('connect', () => {
      tcpConnected = true;
      // Strictly verify TLS certificates (never bypass verification)
      const tlsSocket = tls.connect({
        socket: tcpSocket,
        servername: host,
        rejectUnauthorized: true
      });
      tlsSocket.setTimeout(timeoutMs);

      tlsSocket.on('secureConnect', () => {
        const cert = tlsSocket.getPeerCertificate();
        const protocol = tlsSocket.getProtocol() || '';
        const authorized = Boolean(tlsSocket.authorized);
        tlsSocket.end();
        finish({
          host,
          port,
          tcpConnected: true,
          tlsConnected: true,
          authorized,
          protocol,
          peerCertificatePresent: Boolean(cert && cert.subject),
          error: ''
        });
      });

      tlsSocket.on('timeout', () => {
        tlsSocket.destroy();
        finish({ host, port, tcpConnected: true, tlsConnected: false, peerCertificatePresent: false, error: `TLS handshake timed out after ${timeoutMs}ms` });
      });

      tlsSocket.on('error', (err) => {
        finish({
          host,
          port,
          tcpConnected: true,
          tlsConnected: false,
          peerCertificatePresent: false,
          error: err?.message || 'TLS handshake error'
        });
      });
    });
  });
}

/**
 * Inspect live DNS, outbound public IP, TCP reachability, and strict TLS handshake
 * against the target MongoDB cluster without exposing credentials or disabling TLS.
 */
export async function diagnoseMongoConnectivity({ uri = '', timeoutMs = 2500, checkPublicIp = true } = {}) {
  const target = parseMongoTargetSummary(uri);
  if (!target.configured || !target.host) {
    return {
      configured: false,
      nodeVersion: process.version,
      mongooseVersion: mongoose.version,
      targetHost: target.host,
      databaseName: target.databaseName,
      outboundIpv4: '',
      srvRecords: [],
      txtRecords: [],
      shardProbe: null
    };
  }

  const outboundIpv4Promise = checkPublicIp ? fetchPublicIp('https://api.ipify.org', 1500) : Promise.resolve('');
  let srvRecords = [];
  let txtRecords = [];
  let dnsError = '';

  if (target.scheme === 'mongodb+srv://') {
    try {
      const [srv, txt] = await Promise.all([
        dns.resolveSrv(`_mongodb._tcp.${target.host}`),
        dns.resolveTxt(target.host).catch(() => [])
      ]);
      srvRecords = (Array.isArray(srv) ? srv : []).map((r) => ({ host: r.name, port: r.port }));
      txtRecords = (Array.isArray(txt) ? txt : []).flat();
    } catch (err) {
      dnsError = err?.message || 'SRV DNS lookup failed';
    }
  }

  const probeTarget = srvRecords[0] || {
    host: target.host.split(',')[0].split(':')[0],
    port: Number(target.host.split(',')[0].split(':')[1]) || 27017
  };

  const [outboundIpv4, shardProbe] = await Promise.all([
    outboundIpv4Promise,
    probeTarget.host ? probeShardTcpAndTls({ host: probeTarget.host, port: probeTarget.port, timeoutMs }) : Promise.resolve(null)
  ]);

  return {
    configured: true,
    nodeVersion: process.version,
    mongooseVersion: mongoose.version,
    targetHost: target.host,
    databaseName: target.databaseName,
    outboundIpv4,
    srvRecords,
    txtRecords,
    dnsError,
    shardProbe
  };
}

