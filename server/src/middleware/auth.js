import jwt from 'jsonwebtoken';

export function signAuthToken(user, config) {
  return jwt.sign(
    {
      sub: user.userId,
      email: user.email,
      name: user.name,
      role: user.role
    },
    config.jwtSecret,
    { expiresIn: '24h' }
  );
}

export function requireAuth(config) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: 'Authentication required. Sign in to access M2W Studio APIs.' });
    }
    try {
      const payload = jwt.verify(match[1].trim(), config.jwtSecret);
      req.user = {
        userId: payload.sub,
        email: payload.email,
        name: payload.name,
        role: payload.role || 'agent'
      };
      return next();
    } catch {
      return res.status(401).json({ error: 'Session token is invalid or expired.' });
    }
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    const role = req.user?.role || 'agent';
    if (!roles.includes(role)) {
      return res.status(403).json({
        error: 'Only authorised managers or administrators can perform this action.',
        code: 'ROLE_FORBIDDEN'
      });
    }
    return next();
  };
}

export function validateZod(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues?.[0];
      const field = firstIssue?.path?.length ? `${firstIssue.path.join('.')}: ` : '';
      return res.status(400).json({
        error: `${field}${firstIssue?.message || 'Invalid request payload.'}`,
        issues: parsed.error.issues
      });
    }
    req.validated = parsed.data;
    return next();
  };
}

