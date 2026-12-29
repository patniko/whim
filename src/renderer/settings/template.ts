/** Each tab's id, name and icon. */
const TABS = [
  ['general', 'General', 'settings'],
  ['environment', 'Environment', 'server'],
  ['remote', 'Remote', 'globe'],
  ['tools', 'Tools', 'plug'],
  ['personas', 'Agents', 'bot'],
  ['hotkeys', 'Shortcuts', 'keyboard'],
].map(([id, name, icon]) => `
        <button id="settings-tab-${id}" class="settings-tab-btn" data-tab="${id}" type="button" role="tab" aria-controls="settings-panel-${id}">
          <svg class="icon" aria-hidden="true"><use href="#icon-${icon}"/></svg>
          <span>${name}</span>
        </button>`).join('');

export const SETTINGS_HTML = `
  <div class="settings-modal">
    <nav class="settings-sidebar">
      <div class="settings-sidebar-brand">Settings</div>
      <div class="settings-tabs" role="tablist" aria-label="Settings" aria-orientation="vertical">${TABS}
      </div>
    </nav>
    <div class="settings-main">
      <div class="settings-topbar">
        <h1 id="settings-active-title" class="settings-topbar-title"></h1>
        <button id="settings-close" class="header-icon-btn" type="button" title="Close (Esc)" aria-label="Close settings"><svg class="icon" aria-hidden="true"><use href="#icon-x"/></svg></button>
      </div>
      <div class="settings-content">
        <div id="settings-panel-general" class="settings-tab-panel" data-tab="general" role="tabpanel" aria-labelledby="settings-tab-general">
          <section class="settings-group">
            <h2 class="settings-group-title">Appearance</h2>
            <div class="settings-row">
              <div id="theme-toggle" class="theme-toggle" role="group" aria-label="Theme">
                <button type="button" class="theme-btn" data-theme="light">Light</button>
                <button type="button" class="theme-btn" data-theme="dark">Dark</button>
                <button type="button" class="theme-btn" data-theme="system">System</button>
              </div>
            </div>
            <div class="settings-hint">System follows the light or dark setting of your computer.</div>
            <div class="settings-row">
              <label id="font-setting-label" for="font-setting-trigger">Font</label>
              <div id="font-setting" class="font-picker"></div>
            </div>
            <div class="settings-hint">Used in the interface and canvas. Code stays monospace. Type a name while the list is open to jump to it. Default brings back the original fonts.</div>
            <div id="font-setting-error" class="settings-hint font-setting-error" role="alert" hidden></div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Window</h2>
            <div class="settings-row">
              <label class="settings-checkbox-label">
                <input type="checkbox" id="auto-hide-side-pane-cb" />
                <span>Hide the side pane when you click outside it</span>
              </label>
            </div>
            <div class="settings-hint">When off, it stays open like a normal window. Pinning the pane keeps it open and on top either way. Each canvas has its own pin.</div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Editor</h2>
            <div class="settings-row">
              <label class="settings-checkbox-label">
                <input type="checkbox" id="comment-hover-cb" />
                <span>Open comments when you point at them</span>
              </label>
            </div>
            <div class="settings-hint">When off, a comment opens when you move the cursor into its text.</div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Export destinations</h2>
            <div class="settings-hint">Folders you can save copies of a canvas to, as PDF, Word or Markdown. Choose folders that OneDrive, SharePoint or Google Drive keeps in sync to have the copies on your other devices too.</div>
            <div id="export-destinations-list" class="mcp-list"></div>
            <button id="export-dest-add-btn" class="persona-add-btn" type="button">+ Add destination</button>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Updates</h2>
            <div class="settings-row update-settings-row">
              <div class="update-settings-status">
                <div id="update-current-version" class="update-settings-version">whim</div>
                <div id="update-settings-line" class="settings-hint" role="status"></div>
              </div>
              <button id="update-check-btn" class="workspace-btn" type="button">Check now</button>
            </div>
            <div class="settings-row">
              <label class="settings-checkbox-label">
                <input type="checkbox" id="auto-download-updates-cb" />
                <span>Download updates automatically</span>
              </label>
            </div>
            <div class="settings-hint">whim asks you to restart when an update is ready. When off, it tells you about an update and you choose when to download it.</div>
            <div class="settings-row">
              <button id="update-open-log-btn" class="workspace-btn" type="button">Open update log</button>
            </div>
          </section>
        </div>
        <div id="settings-panel-environment" class="settings-tab-panel" data-tab="environment" role="tabpanel" aria-labelledby="settings-tab-environment">
          <section class="settings-group">
            <h2 class="settings-group-title">Workspace</h2>
            <div class="settings-row">
              <div class="workspace-display">
                <button id="workspace-path" class="workspace-path" type="button" disabled>Not set</button>
                <button id="workspace-btn" class="workspace-btn" type="button">Change…</button>
                <button id="workspace-clear-btn" class="workspace-btn" type="button">Clear…</button>
              </div>
            </div>
            <div class="settings-hint">The folder that holds your spaces, skills and agent data. Agents start here.</div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Profiles</h2>
            <div class="settings-hint">Keep separate workspaces, for example for work and home. Switch between them here, with the whim logo in the side pane, or with the "Switch profile" shortcut.</div>
            <div id="profiles-list" class="profiles-list"></div>
            <button id="profile-add-btn" class="persona-add-btn" type="button">+ Add profile</button>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">GitHub account</h2>
            <div class="settings-row github-account-row">
              <span id="github-account-status" class="github-account-status" role="status">Checking…</span>
              <button id="github-signin-btn" class="workspace-btn hidden" type="button">Sign in</button>
              <button id="github-signin-code-btn" class="workspace-btn hidden" type="button">Use a code</button>
              <button id="github-signin-cancel" class="workspace-btn hidden" type="button">Cancel</button>
              <button id="github-signout-btn" class="workspace-btn hidden" type="button">Sign out…</button>
            </div>
            <div id="github-signin-code" class="github-device-code hidden">
              <code id="github-signin-code-value"></code>
              <button id="github-signin-code-copy" class="workspace-btn" type="button">Copy code and open GitHub</button>
            </div>
            <div class="settings-hint">Copilot runs inside whim, so there is nothing else to install. The Copilot CLI on this computer shares this sign-in: signing out here signs it out too. To continue a worker in the CLI, open its chat and choose Open in Copilot CLI.</div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">AI model</h2>
            <div class="settings-row">
              <select id="model-select" aria-label="AI model"></select>
            </div>
            <div class="settings-hint">Reads what you capture, and runs every agent that doesn't choose its own model.</div>
          </section>
        </div>
        <div id="settings-panel-remote" class="settings-tab-panel" data-tab="remote" role="tabpanel" aria-labelledby="settings-tab-remote">
          <section class="settings-group web-remote-settings">
            <h2 class="settings-group-title">Remote web access</h2>
            <div class="settings-row">
              <label class="settings-checkbox-label">
                <input type="checkbox" id="web-remote-enabled-cb" />
                <span>Use whim from a browser</span>
              </label>
            </div>
            <div class="web-remote-onboarding">
              <img id="web-remote-qr" class="web-remote-qr hidden" alt="QR code that opens whim in a browser" />
              <div id="web-remote-status" class="settings-hint" role="status"></div>
            </div>
            <div id="web-remote-url-list" class="web-remote-url-list"></div>
            <div class="settings-hint">These addresses open the full interface. Without <code>/desktop/</code> they open a lighter one, which is quicker over a slow connection.</div>

            <div id="web-remote-form" class="web-remote-form" data-draft>
              <h3 class="settings-subheading">Networks</h3>
              <div id="web-remote-interface-list" class="web-remote-interface-list"></div>
              <div class="persona-form-error hidden" data-error-for="interfaces" role="alert"></div>
              <div class="settings-hint">A network that is not connected stays chosen, and is used as soon as it returns.</div>
              <div class="settings-row">
                <label for="web-remote-port-input">Port</label>
                <input id="web-remote-port-input" class="cli-path-input web-remote-port-input" type="number" min="1024" max="65535" step="1" />
              </div>
              <div class="persona-form-error hidden" data-error-for="port" role="alert"></div>
              <div class="settings-row">
                <label for="web-remote-tls-mode">Certificate</label>
                <select id="web-remote-tls-mode">
                  <option value="auto">Automatic</option>
                  <option value="custom">My own</option>
                </select>
              </div>
              <div class="settings-hint">Connections from other devices are always encrypted with HTTPS. whim makes its own certificate, which browsers warn about the first time. Your own avoids the warning.</div>
              <div id="web-remote-tls-custom" class="web-remote-tls-custom hidden">
                <div class="settings-row">
                  <label for="web-remote-tls-cert">Certificate file</label>
                  <input id="web-remote-tls-cert" class="cli-path-input" type="text" spellcheck="false" placeholder="~/certificates/fullchain.pem" />
                </div>
                <div class="settings-row">
                  <label for="web-remote-tls-key">Private key file</label>
                  <input id="web-remote-tls-key" class="cli-path-input" type="text" spellcheck="false" placeholder="~/certificates/privkey.pem" />
                </div>
              </div>
              <div class="persona-form-error hidden" data-error-for="certificate" role="alert"></div>
              <div id="web-remote-tls-status" class="settings-hint web-remote-selectable"></div>
              <div class="settings-row">
                <label for="web-remote-allowed-hosts">Extra hostnames</label>
                <input id="web-remote-allowed-hosts" class="cli-path-input" type="text" spellcheck="false" placeholder="whim.example.com, whim.my-tailnet.ts.net" />
              </div>
              <div class="persona-form-error hidden" data-error-for="hostnames" role="alert"></div>
              <div class="settings-hint">Add the names you use to reach whim through a reverse proxy or tunnel, separated by commas. Requests for any other name are refused.</div>
              <div class="persona-form-actions">
                <button id="web-remote-cancel-btn" class="persona-form-cancel" type="button" disabled>Cancel</button>
                <button id="web-remote-save-btn" class="persona-form-save" type="button" disabled>Save</button>
              </div>
            </div>

            <h3 class="settings-subheading">Paired browsers</h3>
            <div class="settings-row">
              <label for="web-remote-token-input">Pairing token</label>
              <input id="web-remote-token-input" class="cli-path-input" type="text" readonly spellcheck="false" />
              <button id="web-remote-regenerate-btn" class="workspace-btn" type="button">Regenerate</button>
            </div>
            <div class="settings-hint">Anyone who has this token, the QR code or an address above can pair a browser and use whim, until you regenerate it. Regenerating it also signs out every paired browser.</div>
            <div id="web-remote-device-list" class="web-remote-device-list"></div>

            <h3 class="settings-subheading">Recent activity</h3>
            <div class="settings-hint">The last 30 requests, without their contents.</div>
            <div id="web-remote-activity-list" class="web-remote-activity-list"></div>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">Remote control</h2>
            <div class="settings-row">
              <label class="settings-checkbox-label">
                <input type="checkbox" id="auto-remote-cb" />
                <span>Turn on remote control for every new worker</span>
              </label>
            </div>
            <div class="settings-hint">Remote control lets you follow and steer a worker from GitHub.</div>
          </section>
        </div>
        <div id="settings-panel-tools" class="settings-tab-panel" data-tab="tools" role="tabpanel" aria-labelledby="settings-tab-tools">
          <section class="settings-group">
            <h2 class="settings-group-title">MCP servers</h2>
            <div class="settings-hint">They give agents more tools. Servers in <code>~/.copilot/mcp-config.json</code> and in Copilot plugins are included on their own. Use that file for servers that need environment variables or headers.</div>
            <div id="mcp-discovered-list" class="mcp-list"></div>
            <div id="mcp-custom-list" class="mcp-list"></div>
            <button id="mcp-add-btn" class="persona-add-btn" type="button">+ Add MCP server</button>
          </section>
          <section class="settings-group">
            <h2 class="settings-group-title">CLI tools</h2>
            <div class="settings-hint">Tell agents which commands on this computer to use, and when.</div>
            <div id="cli-tools-list" class="mcp-list"></div>
            <button id="cli-tool-add-btn" class="persona-add-btn" type="button">+ Add CLI tool</button>
          </section>
        </div>
        <div id="settings-panel-personas" class="settings-tab-panel" data-tab="personas" role="tabpanel" aria-labelledby="settings-tab-personas">
          <div class="agents-split-pane">
            <div class="agents-sidebar">
              <div id="agents-selection-list" class="agents-selection-list"></div>
              <button id="persona-add-btn" class="persona-add-btn" type="button">+ Add agent</button>
            </div>
            <div class="agents-editor" id="agents-editor"></div>
          </div>
        </div>
        <div id="settings-panel-hotkeys" class="settings-tab-panel" data-tab="hotkeys" role="tabpanel" aria-labelledby="settings-tab-hotkeys">
          <div id="hotkeys-list" class="hotkeys-list"></div>
          <button id="hotkeys-reset-all" class="persona-add-btn" type="button">Reset all to defaults</button>
        </div>
      </div>
      <div id="settings-status" class="settings-status hidden" role="status"></div>
    </div>
  </div>`;
