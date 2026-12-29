export const SETTINGS_HTML = `
  <div class="settings-modal">
    <nav class="settings-sidebar">
      <div class="settings-sidebar-brand">
        <span aria-hidden="true">⚙</span>
        <span>Settings</span>
      </div>
      <div class="settings-tabs" role="tablist" aria-label="Settings" aria-orientation="vertical">
        <button id="settings-tab-general" class="settings-tab-btn" data-tab="general" type="button" role="tab" aria-controls="settings-panel-general">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0a8.2 8.2 0 0 1 .701.031C9.444.095 9.99.645 10.16 1.29l.288 1.107c.018.066.079.158.212.224.231.114.454.243.668.386.123.082.233.09.299.071l1.103-.303c.644-.176 1.392.021 1.82.63.27.385.506.792.704 1.218.315.675.111 1.422-.364 1.891l-.814.806c-.049.048-.098.147-.088.294.016.257.016.515 0 .772-.01.147.039.246.088.294l.814.806c.475.469.679 1.216.364 1.891a7.977 7.977 0 0 1-.704 1.217c-.428.61-1.176.807-1.82.63l-1.103-.303c-.066-.019-.176-.011-.299.071a4.909 4.909 0 0 1-.668.386c-.133.066-.194.158-.212.224l-.288 1.107c-.17.645-.716 1.195-1.459 1.259a8.2 8.2 0 0 1-1.402 0c-.743-.064-1.289-.614-1.459-1.259l-.288-1.107c-.018-.066-.079-.158-.212-.224a4.909 4.909 0 0 1-.668-.386c-.123-.082-.233-.09-.299-.071l-1.103.303c-.644.176-1.392-.021-1.82-.63a7.977 7.977 0 0 1-.704-1.218c-.315-.674-.111-1.421.364-1.89l.814-.806c.049-.048.098-.147.088-.294a6.214 6.214 0 0 1 0-.772c.01-.147-.039-.246-.088-.294l-.814-.806C.635 6.045.431 5.298.746 4.623a7.92 7.92 0 0 1 .704-1.217c.428-.61 1.176-.807 1.82-.63l1.103.303c.066.019.176.011.299-.071.214-.143.437-.272.668-.386.133-.066.194-.158.212-.224l.288-1.107C7.71.645 8.256.095 9 .031A8.2 8.2 0 0 1 8 0Zm0 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/></svg>
          <span>General</span>
        </button>
        <button id="settings-tab-environment" class="settings-tab-btn" data-tab="environment" type="button" role="tab" aria-controls="settings-panel-environment">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 1h12.5c.966 0 1.75.784 1.75 1.75v3.5A1.75 1.75 0 0 1 14.25 8H1.75A1.75 1.75 0 0 1 0 6.25v-3.5C0 1.784.784 1 1.75 1ZM1.5 2.75v3.5c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-3.5a.25.25 0 0 0-.25-.25H1.75a.25.25 0 0 0-.25.25Zm.75 6.25h11.5c.966 0 1.75.784 1.75 1.75v2.5A1.75 1.75 0 0 1 13.75 15H2.25A1.75 1.75 0 0 1 .5 13.25v-2.5C.5 9.784 1.284 9 2.25 9Zm-.25 1.75v2.5c0 .138.112.25.25.25h11.5a.25.25 0 0 0 .25-.25v-2.5a.25.25 0 0 0-.25-.25H2.25a.25.25 0 0 0-.25.25ZM4 4.5a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5Zm0 7a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5Z"/></svg>
          <span>Environment</span>
        </button>
        <button id="settings-tab-remote" class="settings-tab-btn" data-tab="remote" type="button" role="tab" aria-controls="settings-panel-remote">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0Zm0 1.5a6.5 6.5 0 0 0-1.473.169c.06.083.117.17.17.258.404.668.682 1.6.844 2.673H4.082c.16-.687.378-1.293.642-1.78.12-.222.247-.41.375-.566A6.526 6.526 0 0 0 2.063 6h2.146c-.039.642-.061 1.31-.061 2 0 .69.022 1.358.061 2H2.063a6.526 6.526 0 0 0 1.413 2.746c.128-.156.255-.344.375-.566.264-.487.483-1.093.642-1.78h1.46c-.163 1.073-.44 2.005-.845 2.673-.053.087-.11.175-.17.258A6.5 6.5 0 1 0 8 1.5Zm.736 8.5c.163 1.073.44 2.005.845 2.673.053.087.11.175.17.258A6.5 6.5 0 0 0 13.937 10h-2.146c-.039-.642-.061-1.31-.061-2 0-.69.022-1.358.061-2h2.146a6.526 6.526 0 0 0-1.413-2.746c-.128.156-.255.344-.375.566-.264.487-.482 1.093-.642 1.78H8.736Zm-3.193 0a26.6 26.6 0 0 0 0 4h2.914a26.6 26.6 0 0 0 0-4H5.543Z"/></svg>
          <span>Remote</span>
        </button>
        <button id="settings-tab-tools" class="settings-tab-btn" data-tab="tools" type="button" role="tab" aria-controls="settings-panel-tools">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.5 0a.75.75 0 0 1 .75.75V3h3.5V.75a.75.75 0 0 1 1.5 0V3h.5a1.75 1.75 0 0 1 1.75 1.75v2.5a4.75 4.75 0 0 1-4 4.69V15.25a.75.75 0 0 1-1.5 0v-2.31a4.75 4.75 0 0 1-4-4.69v-2.5A1.75 1.75 0 0 1 5.25 3h-.5V.75A.75.75 0 0 1 5.5 0ZM4.5 4.75v2.5a3.25 3.25 0 1 0 6.5 0v-2.5a.25.25 0 0 0-.25-.25h-6a.25.25 0 0 0-.25.25Z"/></svg>
          <span>Tools</span>
        </button>
        <button id="settings-tab-personas" class="settings-tab-btn" data-tab="personas" type="button" role="tab" aria-controls="settings-panel-personas">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.5 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Zm0 1.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm6 .5a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm0 1.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1ZM5.5 9.5c2.071 0 3.75 1.679 3.75 3.75a.75.75 0 0 1-.75.75H2.5a.75.75 0 0 1-.75-.75C1.75 11.179 3.429 9.5 5.5 9.5Zm0 1.5a2.252 2.252 0 0 0-2.122 1.5h4.244A2.252 2.252 0 0 0 5.5 11Zm6-.75c1.519 0 2.75 1.231 2.75 2.75a.75.75 0 0 1-.75.75h-2.638a3.2 3.2 0 0 0-.36-1.5h2.022a1.253 1.253 0 0 0-1.024-.748A3.23 3.23 0 0 0 10.4 10.5a2.74 2.74 0 0 1 1.1-.25Z"/></svg>
          <span>Agents</span>
        </button>
        <button id="settings-tab-hotkeys" class="settings-tab-btn" data-tab="hotkeys" type="button" role="tab" aria-controls="settings-panel-hotkeys">
          <svg class="settings-tab-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 3h12.5c.966 0 1.75.784 1.75 1.75v6.5A1.75 1.75 0 0 1 14.25 13H1.75A1.75 1.75 0 0 1 0 11.25v-6.5C0 3.784.784 3 1.75 3ZM1.5 4.75v6.5c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-6.5a.25.25 0 0 0-.25-.25H1.75a.25.25 0 0 0-.25.25ZM3 6h1.5v1.5H3V6Zm2.75 0h1.5v1.5h-1.5V6Zm2.75 0H10v1.5H8.5V6Zm2.75 0h1.5v1.5h-1.5V6ZM3 8.5h1.5V10H3V8.5Zm2.75 0h4.5V10h-4.5V8.5Zm5.75 0H13V10h-1.5V8.5Z"/></svg>
          <span>Shortcuts</span>
        </button>
      </div>
    </nav>
    <div class="settings-main">
      <div class="settings-topbar">
        <h1 id="settings-active-title" class="settings-topbar-title"></h1>
        <button id="settings-close" class="header-icon-btn" type="button" title="Close (Esc)" aria-label="Close settings">✕</button>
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
