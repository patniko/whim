const STYLE_ID = 'mk-agents-style';

const AGENTS = [
  {
    handle: '@agent',
    emoji: '🤖',
    runLocation: 'Local 💻',
    description: 'General-purpose helper. Follows your instructions and works on canvases through comments.'
  },
  {
    handle: '@editor',
    emoji: '✏️',
    runLocation: 'Local 💻',
    description: 'Document editor. Reads selected text and your comment, researches if needed, edits the text directly, and replies explaining the change.'
  },
  {
    handle: '@artifact',
    emoji: '📊',
    runLocation: 'Local 💻',
    description: 'Turns your question into a visual report. Mention it in a comment, and a link to the report appears in the canvas.'
  },
  {
    handle: '@dev',
    emoji: '🛠️',
    runLocation: 'Local 💻',
    description: 'Makes code changes in a separate git worktree and branch, runs tests, and can open a pull request.'
  },
  {
    handle: '@pr',
    emoji: '🔀',
    runLocation: 'Copilot cloud agent 🤖',
    description: 'Hands the work to the Copilot cloud agent on GitHub, which opens a pull request.'
  },
  {
    handle: '@cloud',
    emoji: '☁️',
    runLocation: 'Cloud ☁️',
    description: 'Runs in a temporary cloud environment that is deleted afterwards. Good for untrusted builds and experiments.'
  },
  {
    handle: '@secret-agent',
    emoji: '🕵️',
    runLocation: 'Local 💻 (not saved)',
    description: 'For sensitive material. Its conversation is never saved, and is gone when it finishes.'
  },
  {
    handle: '@sandbox',
    emoji: '📦',
    runLocation: 'Local 💻 (sandboxed)',
    description: 'Runs inside a sandbox that limits which files and network addresses it can reach.'
  }
];

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
  #widget-agents .agents-layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(320px, .8fr); gap: 14px; align-items: stretch; }
  #widget-agents .agents-grid { display: grid; grid-template-columns: repeat( auto-fit, minmax(170px, 1fr) ); gap: 10px; }
  #widget-agents .agent-card { min-height: 118px; display: flex; flex-direction: column; gap: 10px; justify-content: space-between; padding: 14px; cursor: pointer; }
  #widget-agents .agent-card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
  #widget-agents .agent-emoji { width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; border-radius: 14px; background: rgba(255,255,255,.06); border: 1px solid var(--whim-border); font-size: 27px; box-shadow: inset 0 1px 0 rgba(255,255,255,.08); }
  #widget-agents .agent-handle { font-family: var(--whim-mono); font-size: 16px; color: var(--whim-text); letter-spacing: -.02em; }
  #widget-agents .agent-location { align-self: flex-start; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #widget-agents .agent-detail { min-height: 100%; border: 1px solid var(--whim-border-strong); border-radius: var(--whim-radius); background: radial-gradient(circle at 20% 0%, rgba(120,115,255,.16), transparent 38%), rgba(255,255,255,.035); padding: 18px; display: grid; align-content: start; gap: 14px; }
  #widget-agents .detail-head { display: flex; gap: 14px; align-items: center; }
  #widget-agents .detail-emoji { width: 68px; height: 68px; border-radius: 20px; display: inline-flex; align-items: center; justify-content: center; font-size: 42px; background: var(--whim-accent-grad); box-shadow: 0 14px 35px rgba(0,0,0,.24); }
  #widget-agents .detail-title { display: grid; gap: 7px; min-width: 0; }
  #widget-agents .detail-handle { font-family: var(--whim-mono); font-size: 28px; color: var(--whim-text); line-height: 1; }
  #widget-agents .detail-description { color: var(--whim-text-dim); font-size: 15px; line-height: 1.55; }
  #widget-agents .detail-hint { border-top: 1px solid var(--whim-border); padding-top: 12px; color: var(--whim-text-faint); font-size: 13px; }
  #widget-agents .detail-hint code { font-family: var(--whim-mono); color: var(--whim-text); background: rgba(0,0,0,.22); border: 1px solid var(--whim-border); border-radius: 7px; padding: 2px 6px; }
  #widget-agents .badge.agent-hosted { background: rgba(120,115,255,.16); border-color: rgba(145,140,255,.45); color: #d8d4ff; }
  #widget-agents .badge.agent-local { background: rgba(255,255,255,.055); color: var(--whim-text-dim); }
  #widget-agents .agents-kicker { margin-bottom: 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; color: var(--whim-text-dim); font-size: 13px; }
  @media (max-width: 900px) {
    #widget-agents .agents-layout { grid-template-columns: 1fr; }
    #widget-agents .agent-detail { min-height: auto; }
  }
  `;
  document.head.appendChild(s);
}

function badgeClass(runLocation) {
  if (runLocation.startsWith('Cloud')) return 'cloud';
  if (runLocation.startsWith('Copilot cloud agent')) return 'cloud agent-hosted';
  return 'agent-local';
}

function setSelected(el, agent) {
  el.querySelectorAll('[data-agent-card]').forEach((card) => {
    card.classList.toggle('selected', card.dataset.handle === agent.handle);
  });

  const detail = el.querySelector('[data-agent-detail]');
  detail.classList.remove('fade-in');
  detail.innerHTML = `
    <div class="detail-head">
      <span class="detail-emoji" aria-hidden="true">${agent.emoji}</span>
      <div class="detail-title">
        <span class="detail-handle">${agent.handle}</span>
        <span class="badge ${badgeClass(agent.runLocation)}">${agent.runLocation}</span>
      </div>
    </div>
    <div class="detail-description">${agent.description}</div>
    <div class="detail-hint">Use it: @mention <code>${agent.handle}</code> in a canvas comment</div>
  `;
  requestAnimationFrame(() => detail.classList.add('fade-in'));
}

export function init(el) {
  injectStyle();
  el.innerHTML = `
    <div class="win">
      <div class="win-titlebar">
        <div class="win-dots"><span class="win-dot red"></span><span class="win-dot amber"></span><span class="win-dot green"></span></div>
        <span class="win-title">whim · Agents</span>
      </div>
      <div class="win-body">
        <div class="agents-kicker">
          <span>Agents that come with whim</span>
          <span class="badge done">8 agents</span>
        </div>
        <div class="agents-layout">
          <div class="agents-grid" data-agents-grid></div>
          <div class="agent-detail" data-agent-detail aria-live="polite"></div>
        </div>
      </div>
    </div>
  `;

  const grid = el.querySelector('[data-agents-grid]');
  AGENTS.forEach((agent) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card selectable agent-card';
    card.dataset.agentCard = '';
    card.dataset.handle = agent.handle;
    card.innerHTML = `
      <span class="agent-card-top">
        <span class="agent-emoji" aria-hidden="true">${agent.emoji}</span>
        <span class="badge ${badgeClass(agent.runLocation)} agent-location">${agent.runLocation}</span>
      </span>
      <span class="agent-handle">${agent.handle}</span>
    `;
    card.addEventListener('click', () => setSelected(el, agent));
    grid.appendChild(card);
  });

  setSelected(el, AGENTS[0]);
}
