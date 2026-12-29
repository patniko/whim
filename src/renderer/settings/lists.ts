import type { CliToolDefinition, CustomMcpServer, DiscoveredMcpServer } from '../../shared/ipc-contract';
import type { ExportDestination, ExportFormat } from '../../shared/types';
import { describeError } from '../lib/describe-error';
import { icon } from '../lib/icon';
import { button, el, field, formFooter, select, type SettingsContext } from './dom';

interface ListOptions<T> {
  list: HTMLElement;
  add: HTMLElement;
  load(): Promise<T[]>;
  /** Stores the whole list, as every one of these settings is stored. */
  save(items: T[]): Promise<{ ok: true } | { error: string }>;
  /** What tells one entry from another. */
  key(item: T): string;
  describe(item: T): { title: string; detail: string };
  /** The rows of the form, and what they hold: an entry, or what is missing. */
  form(item?: T): { rows: HTMLElement[]; read(): T | string };
}

function card(title: string, detail: string, ...actions: HTMLElement[]): HTMLElement {
  return el('div', { className: 'mcp-card' },
    el('div', { className: 'mcp-card-info' },
      el('div', { className: 'mcp-card-name', textContent: title }),
      el('div', { className: 'mcp-card-meta', textContent: detail, title: detail })),
    actions.length ? el('div', { className: 'persona-card-actions' }, ...actions) : null);
}

/** A list with an Add button and a form that opens in place. Returns the loader. */
function mountList<T>(ctx: SettingsContext, options: ListOptions<T>): () => Promise<void> {
  let items: T[] = [];
  let form: { element: HTMLElement; item?: T } | null = null;

  function render(): void {
    const cards = items.map(item => {
      const { title, detail } = options.describe(item);
      return card(title, detail,
        button(icon('pencil'), 'row-action', () => openForm(item), `Edit ${title}`),
        button(icon('x'), 'row-action row-action--danger', () => void remove(item), `Remove ${title}`));
    });
    options.list.replaceChildren(...cards);
    if (!form) return;
    const edited = form.item;
    const index = edited ? items.findIndex(item => options.key(item) === options.key(edited)) : -1;
    if (index < 0) options.list.append(form.element);
    else cards[index].after(form.element);
  }

  async function load(): Promise<void> {
    items = await options.load();
    render();
  }

  async function remove(item: T): Promise<void> {
    try {
      const result = await options.save(items.filter(other => options.key(other) !== options.key(item)));
      if ('error' in result) ctx.showStatus(result.error, true);
      await load();
    } catch (error) {
      ctx.showStatus(describeError(error), true);
    }
  }

  function openForm(item?: T): void {
    if (form && ctx.drafts.isDirty(form.element)) {
      ctx.showStatus('Save or cancel the open form first.', true);
      form.element.querySelector<HTMLElement>('input, textarea, select')?.focus();
      return;
    }
    const { rows, read } = options.form(item);
    const saveButton = button(item ? 'Save' : 'Add', 'persona-form-save', () => void save());
    const footer = formFooter(button('Cancel', 'persona-form-cancel', close), saveButton);
    const element = el('div', { className: 'persona-form' }, ...rows, footer.error, footer.actions);
    form = { element, item };

    function close(): void {
      ctx.drafts.saved(element, ctx.drafts.revision(element));
      form = null;
      render();
      options.add.focus();
    }

    async function save(): Promise<void> {
      const entry = read();
      if (typeof entry === 'string') return footer.fail(entry);
      const others = items.filter(other => !form?.item || options.key(other) !== options.key(form.item));
      if (others.some(other => options.key(other) === options.key(entry))) {
        return footer.fail(`${options.describe(entry).title} is already in the list.`);
      }
      const revision = ctx.drafts.revision(element);
      const replaced = form?.item;
      const next = replaced ? items.map(other => options.key(other) === options.key(replaced) ? entry : other) : [...items, entry];
      if (!await footer.save(() => options.save(next))) return;
      // Typed into while the save was running: keep it open, as an edit of what was just saved.
      if (ctx.drafts.saved(element, revision)) form = null;
      else form = { element, item: entry };
      await load();
      if (!form) options.add.focus();
    }

    render();
    element.querySelector<HTMLElement>('input')?.focus();
  }

  options.add.addEventListener('click', () => openForm());
  return load;
}

const EXPORT_FORMATS: Record<ExportFormat, string> = { pdf: 'PDF', docx: 'Word', md: 'Markdown' };

export function mountExportDestinations(ctx: SettingsContext): () => Promise<void> {
  return mountList<ExportDestination>(ctx, {
    list: document.getElementById('export-destinations-list')!,
    add: document.getElementById('export-dest-add-btn')!,
    load: () => ctx.api.listExportDestinations(),
    save: items => ctx.api.saveExportDestinations(items) as Promise<{ ok: true } | { error: string }>,
    key: item => item.id,
    describe: item => ({ title: `${item.label} · ${EXPORT_FORMATS[item.defaultFormat]}`, detail: item.path }),
    form(item) {
      const label = el('input', { type: 'text', className: 'persona-form-input', placeholder: 'Work SharePoint', maxLength: 50, value: item?.label ?? '' });
      const folder = el('input', { type: 'text', className: 'persona-form-input', placeholder: '~/OneDrive/Shared', spellcheck: false, value: item?.path ?? '' });
      const format = select(Object.entries(EXPORT_FORMATS).map(([value, name]) => ({ value, label: name })), item?.defaultFormat ?? 'pdf');
      const folderRow = field('Folder', folder);
      folderRow.append(button('Browse…', 'workspace-btn', async () => {
        const result = await ctx.api.selectFolder({ title: 'Choose a folder for exported copies' });
        if (!('path' in result)) return;
        folder.value = result.path;
        folder.dispatchEvent(new Event('input', { bubbles: true }));
      }));
      return {
        rows: [field('Name', label), folderRow, field('Format', format)],
        read() {
          if (!label.value.trim()) return 'Enter a name.';
          if (!folder.value.trim()) return 'Enter a folder.';
          return {
            id: item?.id ?? crypto.randomUUID(),
            label: label.value.trim(),
            path: folder.value.trim(),
            defaultFormat: format.value as ExportFormat,
          };
        },
      };
    },
  });
}

/**
 * The program and its arguments as one line, quoted so that saving it again
 * splits it the same way. Without arguments the command is a line as typed.
 */
function commandLine(server: CustomMcpServer): string {
  if (!server.args?.length) return server.command ?? '';
  return [server.command ?? '', ...server.args].map(word => {
    if (/^[^\s"'\\]+$/.test(word)) return word;
    return word.includes("'") ? `"${word.replace(/"/g, '\\"')}"` : `'${word}'`;
  }).join(' ');
}

const SERVER_TYPES = [
  { value: 'stdio', label: 'Program on this computer (stdio)' },
  { value: 'http', label: 'Web address (HTTP)' },
  { value: 'sse', label: 'Web address (SSE)' },
];

export function mountMcpServers(ctx: SettingsContext): () => Promise<void> {
  const discovered = document.getElementById('mcp-discovered-list')!;
  const loadCustom = mountList<CustomMcpServer>(ctx, {
    list: document.getElementById('mcp-custom-list')!,
    add: document.getElementById('mcp-add-btn')!,
    load: () => ctx.api.listCustomMcp(),
    save: items => ctx.api.saveCustomMcp(items),
    key: item => item.name,
    describe: item => ({
      title: item.name,
      detail: `${item.type} · ${item.type === 'stdio' ? commandLine(item) : item.url}`,
    }),
    form(item) {
      const name = el('input', { type: 'text', className: 'persona-form-input', placeholder: 'github', value: item?.name ?? '' });
      const type = select(SERVER_TYPES, item?.type ?? 'stdio');
      const command = el('input', {
        type: 'text', className: 'persona-form-input', spellcheck: false,
        placeholder: 'npx -y @modelcontextprotocol/server-github', value: item?.type === 'stdio' ? commandLine(item) : '',
      });
      const url = el('input', {
        type: 'text', className: 'persona-form-input', spellcheck: false,
        placeholder: 'http://localhost:3000/mcp', value: item?.url ?? '',
      });
      const commandRow = field('Command', command);
      const urlRow = field('Address', url);
      const showType = () => {
        commandRow.classList.toggle('hidden', type.value !== 'stdio');
        urlRow.classList.toggle('hidden', type.value === 'stdio');
      };
      type.addEventListener('change', showType);
      showType();
      return {
        rows: [field('Name', name), field('Type', type), commandRow, urlRow],
        read() {
          const server = { name: name.value.trim(), tools: item?.tools ?? ['*'] };
          if (!server.name) return 'Enter a name.';
          if (type.value === 'stdio') {
            // whim splits the line into the program and its arguments when it is saved.
            return command.value.trim()
              ? { ...server, type: 'stdio', command: command.value.trim(), args: [] }
              : 'Enter the command that starts the server.';
          }
          if (!/^https?:\/\/\S+$/i.test(url.value.trim())) return 'Enter the address of the server, starting with http:// or https://.';
          return { ...server, type: type.value as 'http' | 'sse', url: url.value.trim() };
        },
      };
    },
  });

  return async () => {
    const servers: DiscoveredMcpServer[] = await ctx.api.listDiscoveredMcp();
    discovered.replaceChildren(...servers.map(server => card(server.name,
      `${server.type} · ${server.url ?? server.command ?? ''} · from ${server.source === 'plugin' ? 'a plugin' : 'your Copilot configuration'}`)));
    await loadCustom();
  };
}

export function mountCliTools(ctx: SettingsContext): () => Promise<void> {
  return mountList<CliToolDefinition>(ctx, {
    list: document.getElementById('cli-tools-list')!,
    add: document.getElementById('cli-tool-add-btn')!,
    load: () => ctx.api.listCliTools(),
    save: items => ctx.api.saveCliTools(items),
    key: item => item.name,
    describe: item => ({ title: item.name, detail: item.description }),
    form(item) {
      const name = el('input', { type: 'text', className: 'persona-form-input', placeholder: 'gh', spellcheck: false, value: item?.name ?? '' });
      const description = el('textarea', {
        className: 'persona-form-textarea', rows: 2, maxLength: 500, value: item?.description ?? '',
        placeholder: 'Use for GitHub: issues, pull requests and actions',
      });
      return {
        rows: [field('Command', name), field('When to use it', description)],
        read() {
          if (!name.value.trim()) return 'Enter the command.';
          if (!description.value.trim()) return 'Say when agents should use it.';
          return { name: name.value.trim(), description: description.value.trim() };
        },
      };
    },
  });
}
