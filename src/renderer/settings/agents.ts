import type { AgentPersona, SandboxPolicy } from '../../shared/ipc-contract';
import { describeError } from '../lib/describe-error';
import { icon } from '../lib/icon';
import { button, confirmAction, el, field, formFooter, select, type SettingsContext } from './dom';

const DEFAULT_AGENT = 'agent';
const HANDLE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const EMOJI = [
  '😀', '😎', '🤖', '👻', '🦊', '🐱', '🐶', '🦁', '🧠', '💡', '🔥', '⚡', '🚀', '🎯', '💻', '🛡️',
  '🌟', '🎨', '🔮', '🧪', '🪄', '👾', '🤠', '🥷', '🦄', '🐙', '🦅', '🐝', '🌈', '❄️', '🌊', '🍀',
];

const RUN_LOCATIONS = [
  { value: 'local', label: 'This computer' },
  { value: 'cloud', label: 'Cloud sandbox' },
  { value: 'cca', label: 'Copilot cloud agent (opens a pull request)' },
];

function toggle(label: string, checked: boolean): { row: HTMLElement; input: HTMLInputElement } {
  const input = el('input', { type: 'checkbox', checked });
  return {
    input,
    row: el('div', { className: 'persona-form-row' },
      el('label', { className: 'settings-checkbox-label' }, input, el('span', { textContent: label }))),
  };
}

/** The editable rules of a sandbox. `read()` returns what the form holds now. */
function sandboxRules(initial: SandboxPolicy): { element: HTMLElement; read(): SandboxPolicy } {
  const title = (text: string) => el('h4', { className: 'sandbox-section-title', textContent: text });
  const check = (label: string, checked: boolean, hint: string) => {
    const { row, input } = toggle(label, checked);
    row.append(el('div', { className: 'persona-form-hint', textContent: hint }));
    return { row, input };
  };
  const folders = (label: string, value: string[], hint: string) => {
    const input = el('textarea', { className: 'persona-form-textarea sandbox-folders', rows: 2, spellcheck: false, value: value.join('\n') });
    return { row: field(label, input, hint), read: () => input.value.split('\n').map(line => line.trim()).filter(Boolean) };
  };

  const space = check("Read and change files in the space's folder", initial.scopeToSpaceFolder, 'Recommended. This is where the agent works.');
  const readwrite = folders('Folders it may also read and change', initial.extraReadwritePaths, 'One full path per line. ~ stands for your home folder.');
  const readonly = folders('Folders it may also read', initial.extraReadonlyPaths, 'One full path per line.');
  const denied = folders('Folders it must never open', initial.extraDeniedPaths, 'One full path per line. This wins over the folders above.');
  const mcp = check('Use MCP servers', initial.allowMcpServers, 'When off, the agent starts without them.');
  const web = check('Fetch web pages', initial.allowWebFetch, 'When off, the agent starts without the web_fetch tool.');
  const internet = check('Let shell commands use the internet', initial.allowOutbound, 'Needed for commands such as git fetch.');
  const local = check('Let shell commands use the local network', initial.allowLocalNetwork, 'This computer (localhost) and other devices on your network.');
  const enforcement = select([
    { value: 'both', label: 'Ask me before it runs commands (recommended)' },
    { value: 'mxc-only', label: "Don't ask" },
  ], initial.enforcementMode);
  const warning = el('div', {
    className: 'persona-form-hint sandbox-warning', role: 'status',
    textContent: 'Everything the sandbox allows happens without asking you, including what it does with MCP servers. Going beyond the sandbox still needs your approval.',
  });
  const showWarning = () => warning.classList.toggle('hidden', enforcement.value !== 'mxc-only');
  enforcement.addEventListener('change', showWarning);
  showWarning();

  return {
    element: el('div', { className: 'sandbox-policy-form' },
      title('Files'), space.row, readwrite.row, readonly.row, denied.row,
      title('Tools'), mcp.row, web.row,
      title('Network'), internet.row, local.row,
      title('Approval'), field('Inside the sandbox', enforcement), warning),
    read: () => ({
      scopeToSpaceFolder: space.input.checked,
      extraReadwritePaths: readwrite.read(),
      extraReadonlyPaths: readonly.read(),
      extraDeniedPaths: denied.read(),
      allowMcpServers: mcp.input.checked,
      allowWebFetch: web.input.checked,
      allowOutbound: internet.input.checked,
      allowLocalNetwork: local.input.checked,
      enforcementMode: enforcement.value === 'mxc-only' ? 'mxc-only' : 'both',
    }),
  };
}

/** A button that shows an emoji and lets the user choose another. */
function emojiPicker(initial: string): { element: HTMLElement; read(): string } {
  let chosen = initial;
  const trigger = button(initial || '🤖', 'emoji-picker-btn', () => popup.classList.contains('hidden') ? open() : close(), 'Choose an emoji');
  trigger.setAttribute('aria-expanded', 'false');
  const choose = (emoji: string) => {
    chosen = emoji;
    trigger.textContent = emoji || '🤖';
    trigger.dispatchEvent(new Event('input', { bubbles: true }));
    close();
    trigger.focus();
  };
  const popup = el('div', { className: 'emoji-picker-popup hidden', role: 'group', 'aria-label': 'Emoji' },
    ...EMOJI.map(emoji => button(emoji, '', () => choose(emoji))),
    button(icon('x'), 'emoji-picker-clear', () => choose(''), 'No emoji'));
  const element = el('span', { className: 'emoji-picker' }, trigger, popup);

  const onOutside = (event: Event) => { if (!element.contains(event.target as Node)) close(); };
  function open(): void {
    popup.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside);
  }
  function close(): void {
    popup.classList.add('hidden');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside);
  }
  element.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || popup.classList.contains('hidden')) return;
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger.focus();
  });
  return { element, read: () => chosen };
}

export function mountAgents(
  ctx: SettingsContext,
  models: { load(): Promise<void>; forAgent(chosen: string): Array<{ value: string; label: string }> },
) {
  const list = document.getElementById('agents-selection-list')!;
  const editor = document.getElementById('agents-editor')!;
  let agents: AgentPersona[] = [];
  let defaultRules: SandboxPolicy;
  let selected: AgentPersona | null = null;
  /** The form on screen. An agent that was never saved exists only there. */
  let form: HTMLElement | null = null;

  function renderList(): void {
    const isNew = selected !== null && !agents.some(agent => agent.id === selected!.id);
    const sorted = [...agents].sort((a, b) => (
      Number(b.handle === DEFAULT_AGENT) - Number(a.handle === DEFAULT_AGENT) || a.handle.localeCompare(b.handle)));
    list.replaceChildren(...[...sorted, ...(isNew ? [selected!] : [])].map(agent => {
      const active = agent.id === selected?.id;
      const item = el('button', {
        type: 'button', className: `agent-list-item${active ? ' active' : ''}`, 'aria-current': active ? 'true' : undefined,
      },
      el('span', { className: 'agent-list-emoji', textContent: agent.emoji || '🤖', 'aria-hidden': 'true' }),
      el('span', { className: 'agent-list-handle', textContent: agent.handle ? `@${agent.handle}` : 'New agent' }));
      item.addEventListener('click', () => { if (canLeave()) show(agent); });
      return item;
    }));
  }

  /** Whether the editor can show something else. Says why when it can't. */
  function canLeave(): boolean {
    if (!form || !ctx.drafts.isDirty(form)) return true;
    ctx.showStatus('Save or cancel your edits to this agent first.', true);
    return false;
  }

  function show(agent: AgentPersona): void {
    const again = selected?.id === agent.id;
    const scroll = again ? editor.scrollTop : 0;
    const refocus = again && form?.contains(document.activeElement);
    selected = agent;
    form = renderEditor(agent);
    editor.replaceChildren(form);
    editor.scrollTop = scroll;
    if (refocus) form.querySelector<HTMLElement>('.persona-form-save')?.focus();
    renderList();
  }

  function showDefault(): void {
    show(agents.find(agent => agent.handle === DEFAULT_AGENT) ?? agents[0]);
  }

  async function load(): Promise<void> {
    [agents, defaultRules] = await Promise.all([
      ctx.api.listPersonas(), ctx.api.getSandboxDefaultPolicy(), models.load(),
    ]);
    if (form && ctx.drafts.isDirty(form)) return renderList();
    const current = agents.find(agent => agent.id === selected?.id);
    if (current) show(current);
    else showDefault();
  }

  /** Go to one agent's sandbox rules, for "Edit sandbox config" in a chat or canvas. */
  function reveal(handle: string): void {
    const agent = agents.find(item => item.handle === handle);
    if (!agent) return ctx.showStatus(`There is no agent called @${handle} any more.`, true);
    if (agent.id !== selected?.id) {
      if (!canLeave()) return;
      show(agent);
    }
    form?.querySelector('.persona-sandbox-row')?.scrollIntoView({ block: 'start' });
  }

  function renderEditor(agent: AgentPersona): HTMLElement {
    const isDefault = agent.handle === DEFAULT_AGENT;
    const isNew = !agents.some(item => item.id === agent.id);

    const emoji = emojiPicker(agent.emoji ?? '');
    const handle = el('input', {
      type: 'text', className: 'persona-form-input', placeholder: 'name', maxLength: 32, spellcheck: false,
      value: agent.handle, readOnly: isDefault, 'aria-label': 'Name',
      title: isDefault ? 'The default agent keeps its name' : '',
    });
    const instructions = el('textarea', {
      className: 'persona-form-textarea', rows: 6, maxLength: 2000, value: agent.instructions,
      placeholder: 'What this agent does and how it should work',
    });
    const model = select(models.forAgent(agent.model), agent.model);
    const location = select(RUN_LOCATIONS, agent.runLocation);
    const modelRow = field('Model', model);

    const sandbox = toggle('Run in a sandbox, which limits the files and commands it can use', agent.sandboxed === true);
    sandbox.row.classList.add('persona-sandbox-row');
    const inherit = toggle('Use the sandbox rules of @agent', !agent.sandboxPolicyOverride);
    const rules = sandboxRules(isDefault ? defaultRules : agent.sandboxPolicyOverride ?? defaultRules);
    const rulesBefore = JSON.stringify(rules.read());
    const rulesSection = el('details', { className: 'sandbox-rules', open: agent.sandboxed === true },
      el('summary', { textContent: isDefault ? 'Default sandbox rules' : 'Sandbox rules' }),
      isDefault ? el('div', {
        className: 'persona-form-hint',
        textContent: 'They apply to @agent when it runs in a sandbox, and to every other agent that uses its rules.',
      }) : null,
      rules.element);
    const yolo = toggle('Start in yolo mode, which never asks for permission', agent.yolo === true);
    const ephemeral = toggle('Keep no history of its work (ephemeral)', agent.ephemeral === true);
    const report = toggle('Publish a report when mentioned in a comment', !!agent.canvas);

    const preview = button('Open config preview', 'persona-form-cancel persona-form-start', async () => {
      const result = await footer.save(() => ctx.api.openSandboxConfigPreview(rules.read()));
      if (result) ctx.showStatus(`Opened ${result.path}`);
    }, 'Open these sandbox rules as the file the Copilot runtime receives');
    const footer = formFooter(
      preview,
      ...(isDefault || isNew ? [] : [button('Delete…', 'persona-form-cancel danger', () => void remove(agent))]),
      button('Cancel', 'persona-form-cancel', cancel),
      button(isNew ? 'Add' : 'Save', 'persona-form-save', () => void save()));

    // An option that doesn't apply where the agent runs is hidden, not cleared,
    // so trying another location and coming back changes nothing.
    function showRelevant(): void {
      const local = location.value === 'local';
      const pullRequests = location.value === 'cca';
      const ownRules = local && (isDefault || (sandbox.input.checked && !inherit.input.checked));
      modelRow.classList.toggle('hidden', pullRequests);
      sandbox.row.classList.toggle('hidden', !local);
      inherit.row.classList.toggle('hidden', !local || isDefault || !sandbox.input.checked);
      rulesSection.classList.toggle('hidden', !ownRules);
      preview.classList.toggle('hidden', !local || !(isDefault || sandbox.input.checked));
      yolo.row.classList.toggle('hidden', pullRequests);
      ephemeral.row.classList.toggle('hidden', pullRequests);
      report.row.classList.toggle('hidden', pullRequests);
    }
    for (const control of [location, sandbox.input, inherit.input]) control.addEventListener('change', showRelevant);
    sandbox.input.addEventListener('change', () => { rulesSection.open = sandbox.input.checked; });
    showRelevant();

    const element = el('div', { className: 'persona-form' },
      el('div', { className: 'persona-form-row' },
        emoji.element, el('span', { className: 'persona-handle-prefix', textContent: '@', 'aria-hidden': 'true' }), handle),
      field('Instructions', instructions), modelRow, field('Runs on', location),
      sandbox.row, inherit.row, rulesSection, yolo.row, ephemeral.row, report.row,
      footer.error, footer.actions);

    function cancel(): void {
      ctx.drafts.saved(element, ctx.drafts.revision(element));
      const stored = agents.find(item => item.id === agent.id);
      if (stored) show(stored);
      else showDefault();
    }

    async function save(): Promise<void> {
      const name = isDefault ? DEFAULT_AGENT : handle.value.trim().replace(/^@/, '').toLowerCase();
      if (!HANDLE.test(name)) return footer.fail('Use 1 to 32 lowercase letters, numbers or dashes for the name.');
      if (agents.some(other => other.handle === name && other.id !== agent.id)) return footer.fail(`There is already an agent called @${name}.`);
      if (!instructions.value.trim()) return footer.fail('Write some instructions first.');

      const local = location.value === 'local';
      const pullRequests = location.value === 'cca';
      const sandboxed = local && sandbox.input.checked;
      const entry: AgentPersona = {
        id: agent.id,
        handle: name,
        instructions: instructions.value.trim(),
        model: model.value,
        runLocation: location.value as AgentPersona['runLocation'],
        emoji: emoji.read() || undefined,
        sandboxed: sandboxed || undefined,
        sandboxPolicyOverride: sandboxed && !isDefault && !inherit.input.checked ? rules.read() : undefined,
        yolo: yolo.input.checked || undefined,
        ephemeral: (!pullRequests && ephemeral.input.checked) || undefined,
        canvas: report.input.checked ? agent.canvas || true : undefined,
      };
      const revision = ctx.drafts.revision(element);
      const saved = await footer.save(async () => {
        if (isDefault && local && JSON.stringify(rules.read()) !== rulesBefore) {
          const result = await ctx.api.saveSandboxDefaultPolicy(rules.read());
          if ('error' in result) return result;
        }
        return ctx.api.savePersonas(agents.some(other => other.id === agent.id)
          ? agents.map(other => other.id === agent.id ? entry : other)
          : [...agents, entry]);
      });
      if (!saved) return;
      const complete = ctx.drafts.saved(element, revision);
      selected = entry;
      await load();
      if (complete) ctx.showStatus(`Saved @${name}.`);
      else footer.fail('Your latest edits are not saved yet.');
    }

    return element;
  }

  async function remove(agent: AgentPersona): Promise<void> {
    const confirmed = await confirmAction(`Delete @${agent.handle}?`,
      'Its instructions and settings are deleted. Your spaces and the work it has done are kept.', 'Delete agent');
    if (!confirmed || !form) return;
    try {
      const result = await ctx.api.savePersonas(agents.filter(other => other.id !== agent.id));
      if ('error' in result) return ctx.showStatus(result.error, true);
    } catch (error) {
      return ctx.showStatus(describeError(error), true);
    }
    ctx.drafts.saved(form, ctx.drafts.revision(form));
    selected = null;
    await load();
    ctx.showStatus(`Deleted @${agent.handle}.`);
  }

  document.getElementById('persona-add-btn')!.addEventListener('click', () => {
    if (!canLeave()) return;
    show({ id: crypto.randomUUID(), handle: '', instructions: '', model: '', runLocation: 'local' });
    form?.querySelector<HTMLElement>('input')?.focus();
  });

  return { load, reveal };
}
