import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import QRCode from 'qrcode';
import { Dialog } from './Dialog';

interface RemoteOverlayProps {
  url?: string;
  /** Both resolve to what to tell the user, if anything. */
  onReset: () => Promise<string | void>;
  onDisable: () => Promise<string | void>;
  onClose: () => void;
}

/** The link that lets another device steer this worker. */
export function RemoteOverlay({ url, onReset, onDisable, onClose }: RemoteOverlayProps) {
  const [qrCode, setQrCode] = useState<string>();
  const [hint, setHint] = useState('');
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let current = true;
    setQrCode(undefined);
    if (url) {
      QRCode.toDataURL(url, { width: 200, margin: 2 }).then(
        image => { if (current) setQrCode(image); },
        error => console.warn('[chat] Drawing the QR code failed:', error));
    }
    return () => { current = false; };
  }, [url]);

  const run = async (action: () => Promise<string | void>) => {
    setWorking(true);
    setHint('');
    try {
      setHint(await action() ?? '');
    } finally {
      setWorking(false);
    }
  };
  const copy = () => navigator.clipboard.writeText(url!).then(
    () => 'Link copied', () => "The link couldn't be copied. Select it and copy it yourself.");

  return (
    <Dialog label="Remote control" className="remote-overlay-panel" onClose={onClose}>
      <header className="remote-overlay-header">
        <span className="remote-overlay-title">Remote control</span>
        <button type="button" className="row-action" onClick={onClose} title="Close" aria-label="Close"><X size={16} aria-hidden /></button>
      </header>
      <div className="remote-overlay-body">
        {url ? (
          <>
            <p className="remote-overlay-desc">Scan the code or open the link to steer this worker from another device.</p>
            {qrCode && <div className="remote-overlay-qr"><img src={qrCode} alt="QR code for the link below" /></div>}
            <a className="remote-overlay-link" href={url} target="_blank" rel="noopener noreferrer">{url}</a>
            <button type="button" className="remote-overlay-copy" onClick={() => void run(copy)}>Copy link</button>
          </>
        ) : (
          <p className="remote-overlay-desc">Remote control is on, but GitHub gave no link for this worker. That happens when its folder isn&apos;t a GitHub repository.</p>
        )}
        <div className="remote-overlay-hint" role="status">{hint}</div>
        <button type="button" className="remote-overlay-reset" disabled={working} title="Turns remote control off and on again, in case the link stopped working"
          onClick={() => void run(onReset)}>
          Reset link
        </button>
        <button type="button" className="remote-overlay-disable" disabled={working} onClick={() => void run(onDisable)}>
          Turn off remote control
        </button>
      </div>
    </Dialog>
  );
}
