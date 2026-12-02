import { randomUUID } from 'node:crypto';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { getTelephonyStatus } from './telephony.js';
import { isValidPhoneNumber, normalizePhoneNumber } from '../utils/phone.js';

export function isWithinCallingHours(startHHMM = '00:00', endHHMM = '23:59', timeZone = 'Asia/Kolkata', now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit'
  });
  const current = fmt.format(now);
  return current >= startHHMM && current <= endHHMM;
}

export async function createCampaignQueueManager(config, store) {
  let mode = store?.getMode?.()?.mode === 'mongodb' ? 'mongodb-persistent' : 'local-persistent';
  let redisError = '';
  let redisClient = null;
  let bullQueue = null;

  if (config.redisUrl) {
    try {
      redisClient = new IORedis(config.redisUrl, {
        maxRetriesPerRequest: null,
        connectTimeout: 2500,
        lazyConnect: true
      });
      await redisClient.connect();
      await redisClient.ping();
      bullQueue = new Queue('m2w-outbound-campaigns', { connection: redisClient });
      mode = 'bullmq-redis';
    } catch (err) {
      redisError = err?.message || 'Redis unreachable';
      console.warn(`Redis connection failed (${redisError}); using persistent database queue fallback (${mode}).`);
      if (redisClient) {
        redisClient.disconnect();
        redisClient = null;
      }
    }
  }

  return {
    getStatus: () => ({
      mode: mode === 'bullmq-redis'
        ? 'bullmq-redis'
        : (store?.getMode?.()?.mode === 'mongodb' ? 'mongodb-persistent' : 'local-persistent'),
      persistent: true,
      redisError
    }),

    async close() {
      if (bullQueue) await bullQueue.close();
      if (redisClient) await redisClient.quit().catch(() => {});
    },

    /**
     * Prepares and validates a campaign run with invalid-phone detection, duplicate suppression,
     * DNC suppression, consent checking, calling-hours gating, and telephony readiness gating.
     */
    async prepareCampaignExecution(campaignId) {
      const campaign = await store.getCampaign(campaignId);
      if (!campaign) {
        const err = new Error('Campaign not found.');
        err.statusCode = 404;
        throw err;
      }

      const settings = await store.getSettings();
      const telephony = getTelephonyStatus(config, settings);
      const allLeads = await store.listLeads({ includeArchived: true });
      const leadMap = new Map(allLeads.map((l) => [l.leadId, l]));

      const globalDncPhones = new Set(
        allLeads
          .filter((l) => l.doNotCall || l.classification === 'DO_NOT_CALL')
          .map((l) => (l.phone || '').replace(/[^\d+]/g, ''))
          .filter(Boolean)
      );

      const withinHours = isWithinCallingHours(campaign.callingHoursStart, campaign.callingHoursEnd, campaign.timezone);
      const queueItems = [];
      const seenLeadIds = new Set();
      const seenPhones = new Set();
      let queuedCount = 0;
      let dncSkipped = 0;
      let consentSkipped = 0;
      let invalidPhoneSkipped = 0;
      let duplicateSkipped = 0;
      let telephonyBlocked = 0;

      for (const leadId of campaign.leadIds || []) {
        if (seenLeadIds.has(leadId)) {
          duplicateSkipped += 1;
          continue;
        }
        seenLeadIds.add(leadId);

        const lead = leadMap.get(leadId);
        if (!lead) continue;
        const normalizedPhone = normalizePhoneNumber(lead.normalizedPhone || lead.phone);
        const cleanPhone = (lead.phone || '').replace(/[^\d+]/g, '');
        const hasValidPhone = isValidPhoneNumber(normalizedPhone);

        if (hasValidPhone && seenPhones.has(normalizedPhone)) {
          duplicateSkipped += 1;
          continue;
        }
        if (hasValidPhone) seenPhones.add(normalizedPhone);

        const isDnc = lead.doNotCall || lead.classification === 'DO_NOT_CALL' || (cleanPhone && globalDncPhones.has(cleanPhone));
        const hasConsent = Boolean(lead.consentBasis && lead.consentBasis !== 'pending_verification' && lead.consentBasis !== 'Customer opted out');

        let status = 'queued';
        let errorReason = '';

        if (!hasValidPhone) {
          status = 'blocked_invalid_phone';
          errorReason = 'Missing or invalid phone number — update customer contact before calling.';
          invalidPhoneSkipped += 1;
        } else if (campaign.respectDnd && isDnc) {
          status = 'blocked_dnc';
          errorReason = 'Suppressed by global Do-Not-Call (DNC) list.';
          dncSkipped += 1;
        } else if (campaign.requireExplicitConsent && !hasConsent) {
          status = 'blocked_no_consent';
          errorReason = 'Documented consent or lawful basis required before automated dialing.';
          consentSkipped += 1;
        } else if (!telephony.telephonyReady) {
          status = 'blocked_no_telephony';
          errorReason = `Sarvam Voice Agents Outbound Calling is Not Ready until live deployment verification succeeds for ${telephony.activeCallingNumber || config.activeCallingNumber || '+917971414478'}.`;
          telephonyBlocked += 1;
        } else {
          queuedCount += 1;
        }

        const item = {
          itemId: `cqi-${randomUUID().slice(0, 8)}`,
          campaignId,
          leadId: lead.leadId,
          leadName: lead.name,
          leadPhone: lead.phone,
          status,
          attempts: 0,
          lastAttemptAt: '',
          errorReason,
          createdAt: new Date().toISOString()
        };
        queueItems.push(item);

        if (status === 'queued' && bullQueue) {
          await bullQueue.add('dial-lead', { campaignId, leadId: lead.leadId }, { attempts: campaign.maxRetries + 1 });
        }
      }

      await store.replaceCampaignQueue(campaignId, queueItems);
      const nextStatus = queuedCount > 0 ? 'running' : 'paused';
      const updated = await store.updateCampaign(campaignId, {
        status: nextStatus,
        stats: {
          total: queueItems.length,
          queued: queuedCount,
          completed: campaign.stats?.completed || 0,
          failed: telephonyBlocked + consentSkipped + invalidPhoneSkipped,
          hotLeads: campaign.stats?.hotLeads || 0,
          dncSkipped
        }
      });

      return {
        campaign: updated,
        queueItems,
        withinCallingHours: withinHours,
        telephonyReady: telephony.telephonyReady,
        summary: {
          total: queueItems.length,
          queued: queuedCount,
          dncSkipped,
          consentSkipped,
          invalidPhoneSkipped,
          duplicateSkipped,
          telephonyBlocked,
          queueEngine: mode
        }
      };
    },

    async resumeCampaign(campaignId) {
      const existing = await store.getCampaign(campaignId);
      if (!existing) {
        const err = new Error('Campaign not found.');
        err.statusCode = 404;
        throw err;
      }
      if (existing.status === 'cancelled') {
        const err = new Error('Cancelled campaigns cannot be resumed. Duplicate or create a new campaign instead.');
        err.statusCode = 400;
        throw err;
      }
      const items = await store.listQueueItems(campaignId);
      if (items.length === 0) {
        return this.prepareCampaignExecution(campaignId);
      }
      const settings = await store.getSettings();
      const telephony = getTelephonyStatus(config, settings);
      const queuedCount = items.filter((i) => i.status === 'queued').length;
      if (!telephony.telephonyReady || queuedCount === 0) {
        const paused = await store.updateCampaign(campaignId, { status: 'paused' });
        return {
          campaign: paused,
          queueItems: items,
          telephonyReady: telephony.telephonyReady,
          resumed: false,
          summary: {
            total: items.length,
            queued: queuedCount,
            queueEngine: mode
          }
        };
      }
      const running = await store.updateCampaign(campaignId, { status: 'running' });
      return {
        campaign: running,
        queueItems: items,
        telephonyReady: telephony.telephonyReady,
        resumed: true,
        summary: {
          total: items.length,
          queued: queuedCount,
          queueEngine: mode
        }
      };
    },

    async cancelCampaign(campaignId) {
      const existing = await store.getCampaign(campaignId);
      if (!existing) {
        const err = new Error('Campaign not found.');
        err.statusCode = 404;
        throw err;
      }
      await store.cancelCampaignQueue(campaignId);
      const items = await store.listQueueItems(campaignId);
      const updated = await store.updateCampaign(campaignId, {
        status: 'cancelled',
        stats: {
          ...(existing.stats || {}),
          queued: 0,
          total: items.length
        }
      });
      return { campaign: updated, queueItems: items };
    }
  };
}

