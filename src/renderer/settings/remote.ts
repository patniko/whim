import type {
  InterfaceScope,
  WebRemoteBindSelection,
  WebRemoteBindingStatus,
  WebRemoteConfigError,
  WebRemoteState,
} from '../../shared/ipc-contract';
import { describeError } from '../lib/describe-error';
import { button, el, type SettingsContext } from './dom';

const SCOPE_NOTES: Record<InterfaceScope, string> = {
  loopback: 'Only this computer can connect.',
  private: 'Any device on this local network can connect.',
  vpn: 'Devices on this VPN or tunnel can connect.',
  public: 'Careful: anyone on the internet may be able to reach this address.',
};

const BINDING_STATES: Record<WebRemoteBindingStatus['state'], string> = {
  listening: 'Listening',
  pending: 'Waiting for the network',
  failed: 'Failed',
};

/** How often the open tab asks for new browsers and requests. */
const REFRESH_MS = 5_000;

/** A selection is an interface, not an address: addresses change, and the choice should survive that. */
function selectionKey(selection: WebRemoteBindSelection): string {
  switch (selection.kind) {
    case 'interface': return `i:${selection.interfaceName}:${selection.family}`;
    case 'address': return `a:${selection.address}`;
    case 'all': return `*:${selection.family}`;
  }
}

export function mountRemoteAccess(ctx: SettingsContext, isActive: () => boolean) {
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const enabled = byId<HTMLInputElement>('web-remote-enabled-cb');
  const status = byId('web-remote-status');
  const form = byId('web-remote-form');
  const interfaces = byId('web-remote-interface-list');
  const port = byId<HTMLInputElement>('web-remote-port-input');
  const tlsMode = byId<HTMLSelectElement>('web-remote-tls-mode');
  const certificate = byId('web-remote-tls-custom');
  const certPath = byId<HTMLInputElement>('web-remote-tls-cert');
  const keyPath = byId<HTMLInputElement>('web-remote-tls-key');
  const hostnames = byId<HTMLInputElement>('web-remote-allowed-hosts');
  const save = byId<HTMLButtonElement>('web-remote-save-btn');
  const cancel = byId<HTMLButtonElement>('web-remote-cancel-btn');
  const regenerate = byId<HTMLButtonElement>('web-remote-regenerate-btn');

  let state: WebRemoteState;
  let offered = new Map<string, WebRemoteBindSelection>();
  const drawn = new Map<string, string>();

  /** The open tab refreshes on a timer, which must not take the focus from a control that stays the same. */
  function whenChanged(part: string, data: unknown, draw: () => void): void {
    const signature = JSON.stringify(data);
    if (drawn.get(part) === signature) return;
    drawn.set(part, signature);
    draw();
  }

  function showStatus(message: string, isError = false): void {
    if (status.textContent !== message) status.textContent = message;
    status.classList.toggle('web-remote-error', isError);
  }

  function showFieldError(refused: WebRemoteConfigError | null): void {
    form.querySelectorAll<HTMLElement>('[data-error-for]').forEach(line => {
      const message = refused?.field === line.dataset.errorFor ? refused!.error : '';
      line.textContent = message;
      line.classList.toggle('hidden', !message);
    });
  }

  /** The live interfaces, plus chosen ones that are down: those stay chosen and are used when they return. */
  function renderInterfaces(): void {
    offered = new Map();
    const labels = new Map<string, { label: string; scope: InterfaceScope }>();
    const offer = (selection: WebRemoteBindSelection, label: string, scope: InterfaceScope) => {
      const key = selectionKey(selection);
      if (offered.has(key)) return;
      offered.set(key, selection);
      labels.set(key, { label, scope });
    };
    const bindings = new Map(state.bindings.map(binding => [selectionKey(binding.selection), binding]));
    const withIPv4 = new Set(state.interfaces.filter(({ family }) => family === 'IPv4').map(({ name }) => name));
    for (const { name, address, family, scope, label } of state.interfaces) {
      // The same network under a second, much longer address would only be in the way.
      if (family === 'IPv6' && withIPv4.has(name)) continue;
      offer(scope === 'loopback' ? { kind: 'address', address } : { kind: 'interface', interfaceName: name, family }, label, scope);
    }
    for (const binding of state.bindings) offer(binding.selection, binding.label, binding.scope);
    offer({ kind: 'all', family: 'IPv4' }, 'All networks (0.0.0.0)', 'public');

    const chosen = new Set(state.selections.map(selectionKey));
    interfaces.replaceChildren(...[...offered.keys()].map(key => {
      const { label, scope } = labels.get(key)!;
      const binding = state.enabled ? bindings.get(key) : undefined;
      return el('label', { className: 'settings-checkbox-label web-remote-interface-option' },
        el('input', { type: 'checkbox', value: key, checked: chosen.has(key) }),
        el('span', {}, label, el('span', { className: 'web-remote-scope-note', textContent: SCOPE_NOTES[scope] })),
        binding ? el('span', {
          className: `web-remote-binding-state web-remote-binding-${binding.state}`,
          textContent: binding.state === 'listening'
            ? `${BINDING_STATES.listening} on ${binding.addresses.map(address => `${address.includes(':') ? `[${address}]` : address}:${state.port}`).join(', ')}`
            : `${BINDING_STATES[binding.state]}${binding.detail ? `: ${binding.detail}` : ''}`,
        }) : null);
    }));
  }

  /** Fill in the form with what is stored. Edits in progress are only dropped by Cancel or Save. */
  function renderForm(): void {
    if (ctx.drafts.isDirty(form)) return;
    port.value = String(state.port);
    tlsMode.value = state.tls.mode;
    certPath.value = state.tlsCertPath;
    keyPath.value = state.tlsKeyPath;
    hostnames.value = state.allowedHosts.join(', ');
    whenChanged('interfaces', [state.enabled, state.port, state.interfaces, state.bindings, state.selections], renderInterfaces);
    showFieldError(null);
    showEditing();
  }

  function showEditing(): void {
    certificate.classList.toggle('hidden', tlsMode.value !== 'custom');
    const editing = ctx.drafts.isDirty(form);
    save.disabled = !editing;
    cancel.disabled = !editing;
  }

  function describeEncryption(): string {
    const { tls } = state;
    if (tls.error) return `The certificate can't be used: ${tls.error}`;
    if (!tls.active) return 'Not needed while only this computer can connect.';
    const expiry = tls.expiresAt ? new Date(tls.expiresAt) : null;
    const day = expiry?.toLocaleDateString(undefined, { dateStyle: 'long' });
    return [
      'HTTPS is on.',
      expiry && (expiry.getTime() < Date.now() ? `The certificate expired on ${day}, so browsers will refuse it.` : `The certificate is valid until ${day}.`),
      tls.fingerprint && `Its SHA-256 fingerprint is ${tls.fingerprint}`,
    ].filter(Boolean).join(' ');
  }

  function renderConnection(): void {
    const onlyThisComputer = state.bindings.every(binding => binding.scope === 'loopback');
    const waiting = state.bindings.filter(binding => binding.state !== 'listening');
    if (!state.enabled) showStatus('Remote web access is off.');
    else if (!state.bindings.some(binding => binding.state === 'listening')) {
      showStatus(state.error || 'Remote web access is on, but it is not running.', true);
    } else if (waiting.length > 0) {
      showStatus('Running, but not on every chosen network. The list below says why.', waiting.some(binding => binding.state === 'failed'));
    } else if (onlyThisComputer) {
      showStatus('Running for browsers on this computer. To use whim from your phone, choose a network below.');
    } else showStatus('Running. Scan the code with your phone, or open one of the addresses.');

    const qr = byId<HTMLImageElement>('web-remote-qr');
    const showQr = state.enabled && !onlyThisComputer && state.qrDataUrl !== null;
    qr.classList.toggle('hidden', !showQr);
    if (showQr) qr.src = state.qrDataUrl!;
    else qr.removeAttribute('src');
    byId('web-remote-url-list').replaceChildren(...(state.enabled ? state.urls : [])
      .map(url => el('div', { className: 'web-remote-url', textContent: url })));
    byId('web-remote-tls-status').textContent = state.enabled ? describeEncryption() : '';
  }

  function renderBrowsers(): void {
    byId('web-remote-device-list').replaceChildren(...(state.devices.length === 0
      ? [el('div', { className: 'settings-hint', textContent: 'No browser is paired yet.' })]
      : state.devices.map(device => el('div', { className: 'web-remote-device' },
        el('span', { textContent: device.label }),
        el('span', {
          className: 'web-remote-device-meta',
          textContent: `last seen ${new Date(device.lastSeenAt).toLocaleString()}${device.lastAddress ? ` from ${device.lastAddress}` : ''}`,
        }),
        button('Sign out', 'workspace-btn', () => void change(() => ctx.api.revokeWebRemoteDevice(device.id)), `Sign out ${device.label}`)))));
  }

  function renderActivity(): void {
    byId('web-remote-activity-list').replaceChildren(...(state.activity.length === 0
      ? [el('div', { className: 'settings-hint', textContent: 'No requests yet.' })]
      : state.activity.map(entry => el('div', { className: `web-remote-activity ${entry.outcome}` },
        el('span', { textContent: new Date(entry.at).toLocaleTimeString() }),
        el('span', { className: 'web-remote-activity-what', textContent: entry.channel ?? `${entry.method} ${entry.path}` }),
        el('span', { textContent: `${entry.identity} · ${entry.remoteAddress}` }),
        el('span', { className: 'web-remote-activity-status', textContent: `${entry.status} · ${entry.durationMs} ms` })))));
  }

  function render(next: WebRemoteState): void {
    state = next;
    enabled.checked = state.enabled;
    byId<HTMLInputElement>('web-remote-token-input').value = state.token;
    renderConnection();
    renderForm();
    whenChanged('browsers', state.devices, renderBrowsers);
    whenChanged('activity', state.activity, renderActivity);
  }

  async function load(): Promise<void> {
    render(await ctx.api.getWebRemoteState());
  }

  /** Run a change that answers with the new state. If it could not be saved, the window's notice offers to retry. */
  async function change(write: () => Promise<WebRemoteState>): Promise<void> {
    try {
      render(await write());
    } catch (error) {
      await load();
      showStatus(describeError(error), true);
    }
  }

  enabled.addEventListener('change', () => {
    showStatus(enabled.checked ? 'Starting…' : 'Stopping…');
    void change(() => ctx.api.setWebRemoteEnabled(enabled.checked));
  });

  regenerate.addEventListener('click', () => void change(() => ctx.api.regenerateWebRemoteToken()));

  for (const event of ['input', 'change']) form.addEventListener(event, showEditing);

  cancel.addEventListener('click', () => {
    ctx.drafts.saved(form, ctx.drafts.revision(form));
    drawn.delete('interfaces');
    renderForm();
  });

  save.addEventListener('click', async () => {
    const revision = ctx.drafts.revision(form);
    save.disabled = cancel.disabled = true;
    showFieldError(null);
    try {
      const result = await ctx.api.setWebRemoteConfig({
        port: Number(port.value),
        selections: [...interfaces.querySelectorAll<HTMLInputElement>('input:checked')].map(input => offered.get(input.value)!),
        tlsMode: tlsMode.value === 'custom' ? 'custom' : 'auto',
        tlsCertPath: certPath.value,
        tlsKeyPath: keyPath.value,
        allowedHosts: hostnames.value.split(',').map(host => host.trim()).filter(Boolean),
      });
      if ('field' in result) showFieldError(result);
      else {
        ctx.drafts.saved(form, revision);
        drawn.delete('interfaces');
        render(result);
      }
    } catch (error) {
      ctx.showStatus(describeError(error), true);
    } finally {
      showEditing();
    }
  });

  setInterval(() => {
    if (!isActive() || document.hidden || !enabled.checked) return;
    void ctx.api.getWebRemoteState().then(render, () => {});
  }, REFRESH_MS);

  return { load };
}
