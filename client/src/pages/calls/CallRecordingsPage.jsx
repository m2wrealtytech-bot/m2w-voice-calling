import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Disc, FileText, ShieldAlert } from 'lucide-react';
import {
  Card,
  CardHeader,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  PageHeader,
  StatusPill
} from '../../components/UI.jsx';
import AuthenticatedAudioPlayer from './AuthenticatedAudioPlayer.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  formatChannelLabel,
  formatRecordingReason,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

export default function CallRecordingsPage({ uiMode = 'simple', user }) {
  const isSalesExec = user?.role === 'agent';
  const [recordings, setRecordings] = useState([]);
  const [filter, setFilter] = useState('all'); // 'all' | 'stored' | 'blocked'
  const [busy, setBusy] = useState(true);
  const [errorObj, setErrorObj] = useState(null);

  useEffect(() => {
    apiFetch('/api/recordings')
      .then((res) => setRecordings(res.recordings || []))
      .catch((err) => setErrorObj(humanizeError(err)))
      .finally(() => setBusy(false));
  }, []);

  if (busy) return <LoadingState label="Loading call recordings..." />;

  const filtered = recordings.filter((rec) => {
    if (filter === 'stored') return rec.status === 'stored';
    if (filter === 'blocked') return rec.status !== 'stored';
    return true;
  });

  const playableCount = recordings.filter((r) => r.status === 'stored').length;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Consent-Protected Call Audio"
        title="Call Recordings"
        subtitle="Only recordings with verified customer consent can be played back. All other calls remain safely documented with written transcripts."
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} />}

      <Card>
        <CardHeader
          title={`Audio Log (${recordings.length} calls)`}
          subtitle={`${playableCount} recording(s) ready to listen · ${recordings.length - playableCount} transcript-only or skipped for privacy`}
          action={
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`px-2.5 py-1 rounded-md font-semibold ${filter === 'all' ? 'bg-white dark:bg-slate-900 text-teal-700 shadow-xs' : 'text-slate-500'}`}
              >
                All ({recordings.length})
              </button>
              <button
                type="button"
                onClick={() => setFilter('stored')}
                className={`px-2.5 py-1 rounded-md font-semibold ${filter === 'stored' ? 'bg-white dark:bg-slate-900 text-teal-700 shadow-xs' : 'text-slate-500'}`}
              >
                Ready to Play ({playableCount})
              </button>
              <button
                type="button"
                onClick={() => setFilter('blocked')}
                className={`px-2.5 py-1 rounded-md font-semibold ${filter === 'blocked' ? 'bg-white dark:bg-slate-900 text-teal-700 shadow-xs' : 'text-slate-500'}`}
              >
                Transcript Only ({recordings.length - playableCount})
              </button>
            </div>
          }
        />

        {filtered.length === 0 ? (
          <EmptyState
            icon={Disc}
            title="No recordings in this view"
            description="When consented customer phone calls complete, their audio files appear here for team quality review."
          />
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {filtered.map((rec) => {
              const displayPhone = rec.phone
                ? (isSalesExec ? maskPhoneDisplay(rec.phone) : rec.phone)
                : 'No phone number';
              const playable = rec.status === 'stored' && rec.playbackUrl;
              return (
                <div key={rec.recordingId} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white">
                        {rec.customerName || displayPhone}
                      </span>
                      {rec.customerName && (
                        <span className="text-slate-500 font-mono text-[11px]">{displayPhone}</span>
                      )}
                      <StatusPill tone={playable ? 'emerald' : 'amber'}>
                        {playable ? <Disc className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
                        {formatRecordingReason(rec)}
                      </StatusPill>
                    </div>
                    <div className="text-slate-500">
                      {formatChannelLabel(rec.channel)} · {formatDateTime(rec.startedAt)}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    {playable ? (
                      <AuthenticatedAudioPlayer url={rec.playbackUrl} label="Listen to Call" />
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800/70">
                        <FileText className="w-3.5 h-3.5" /> Written transcript available
                      </span>
                    )}
                    <Link
                      to={`/calls/${rec.callId}`}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/50"
                    >
                      Read Transcript
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

