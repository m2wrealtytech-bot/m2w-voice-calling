import { useEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { apiRawFetch } from '../../lib/api.js';

export default function AuthenticatedAudioPlayer({ url, label = 'Listen to Recording' }) {
  const [blobUrl, setBlobUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);

  const loadAudio = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiRawFetch(url);
      if (!res.ok) {
        const msg = await res.json().catch(() => ({}));
        throw new Error(msg.error || `Audio unavailable (${res.status})`);
      }
      const blob = await res.blob();
      setBlobUrl(URL.createObjectURL(blob));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  if (blobUrl) {
    return <audio controls autoPlay src={blobUrl} className="h-8 max-w-[260px]" />;
  }

  return (
    <div className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={loadAudio}
        disabled={loading}
        className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold px-3 py-1.5 disabled:opacity-50"
      >
        <Volume2 className="w-3.5 h-3.5" />
        {loading ? 'Loading...' : label}
      </button>
      {error && <span className="text-[11px] text-rose-600">{error}</span>}
    </div>
  );
}

