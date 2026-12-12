/**
 * dsh-handoff-button — Client half (browser bundle).
 *
 * Registers one icon button per finalized assistant message inside the
 * `conversation.chat.assistant-actions` action strip (order 100, after the
 * shipped feedback entry at 10). Visual style mirrors the shipped IconActions
 * chrome (copy / branch): a 28x28 round ghost button with a 16px icon, and a
 * real Tooltip (the same primitives Tooltip the copy/branch buttons use).
 *
 * Icon: the "History" icon from Magnific (Freepik), id history_12855621.
 * The icon is served same-origin by the Host route `/handoff/icon` (the packaged
 * `assets/write.png`), rendered through a CSS mask so the glyph follows
 * `currentColor` (theme tokens) with zero external network dependency.
 *
 * States:
 * - idle: history icon — click POSTs to `/handoff/write` (same origin).
 * - busy: dimmed history icon (disabled).
 * - done: green check icon for ~2s, then auto-resets to idle. Clicking in the
 *   done state opens the generated file through the Host
 *   (`remote.session.openWorkspacePath`) so DSH / better-sidebar can show it
 *   in the in-app editor instead of a raw browser tab.
 * - error: red warning icon (click retries).
 *
 * This file is a classic script registered through the client module loader:
 * `window.__ModuleLoader__.load({ id, factory })` with a lazy CJS factory.
 * `require` resolves platform seed words (react, @deepseek-ai/... ) and graph
 * rows. The plugin module exports `apply(ctx)` and `inject` (service names).
 */
window.__ModuleLoader__.load({
  id: 'dsh-handoff-button',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
    const Tooltip = primitives.Tooltip;
    // Icon exports were renamed in DSH 0.1.7 (size suffix dropped in favor of
    // Regular/Medium weights); resolve whichever name this runtime exports.
    const IconCheckOutline16 = primitives.IconCheckOutline16 || primitives.IconCheckOutlineRegular || primitives.IconCheckOutlineMedium;
    const IconWarningOutline16 = primitives.IconWarningOutline16 || primitives.IconWarningOutlineRegular || primitives.IconWarningOutlineMedium;
    // Last-resort glyph so a future rename degrades to nothing instead of a React crash.
    const NullIcon = () => null;


    const CSS = [
      '.dsh-handoff-btn{width:28px;height:28px;color:var(--dsw-alias-label-tertiary,#999);cursor:pointer;background:0 0;border:none;border-radius:28px;justify-content:center;align-items:center;padding:6px;display:inline-flex}',
      '.dsh-handoff-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#ccc)}',
      '.dsh-handoff-btn[data-state="busy"]{opacity:.5;cursor:wait}',
      '.dsh-handoff-btn[data-state="done"]{color:var(--dsw-alias-state-success-primary,#3fb950)}',
      '.dsh-handoff-btn[data-state="error"]{color:var(--dsw-alias-state-error-primary,#f85149)}',
      '.dsh-handoff-icon{width:16px;height:16px;display:inline-block;flex:none;background-color:currentColor;-webkit-mask:url(\'/handoff/icon\') center/contain no-repeat;mask:url(\'/handoff/icon\') center/contain no-repeat}',
    ].join('\n');

    function injectStyle() {
      const el = document.createElement('style');
      el.setAttribute('data-plugin', 'dsh-handoff-button');
      el.textContent = CSS;
      document.head.append(el);
    }

    // Icon glyph rendered through a CSS mask (color = currentColor); the image is
    // served same-origin by the Host route /handoff/icon (assets/write.png).
    function IconHistory() {
      return React.createElement('span', { className: 'dsh-handoff-icon', 'aria-hidden': true });
    }

    function isAbsolutePath(value) {
      return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
    }

    function resolveOpenPath(absPath, rel, cwd) {
      if (absPath && isAbsolutePath(absPath)) return absPath;
      if (rel && isAbsolutePath(rel)) return rel;
      if (!rel) return '';
      if (!cwd) return rel;
      return String(cwd).replace(/[/\\]+$/, '') + '/' + String(rel).replace(/^[/\\]+/, '');
    }

    function sessionRemote(ctx) {
      if (ctx.remote && ctx.remote.session) return ctx.remote.session;
      if (typeof ctx.get === 'function') return ctx.get('remote.session') || null;
      return null;
    }

    async function openInApp(ctx, path) {
      const session = sessionRemote(ctx);
      if (!session || typeof session.openWorkspacePath !== 'function') {
        throw new Error('cannot open file in app (remote.session unavailable)');
      }
      const result = await session.openWorkspacePath({ path: path });
      if (result && result.ok === false) {
        const err = result.error;
        throw new Error((err && err.message) || 'open failed');
      }
    }

    function HandoffButton(props, ctx) {
      const [state, setState] = React.useState('idle');
      const [rel, setRel] = React.useState(''); // relative path of the generated file
      const [absPath, setAbsPath] = React.useState('');
      const sessionId = props && props.sessionId;
      const messageId = props && props.messageId;
      const useSessions = props && props.useSessions;
      const cwd = useSessions ? useSessions(function (s) {
        const row = s && s.byId && sessionId ? s.byId[sessionId] : null;
        return row && row.cwd ? row.cwd : '';
      }) : '';
      const onClick = async (ev) => {
        if (state === 'busy') return;
        if (state === 'done') {
          const target = resolveOpenPath(absPath, rel, cwd);
          if (!target) return;
          try {
            await openInApp(ctx, target);
          } catch (err) {
            setState('error');
            setRel(String((err && err.message) || 'open failed'));
          }
          return;
        }
        let focus = '';
        if (ev && ev.altKey) {
          const typed = window.prompt('Focus for the next session? (leave empty to summarize the whole session)', '');
          if (typed === null) return;
          focus = String(typed).trim();
        }
        setState('busy');
        setRel('');
        setAbsPath('');
        // Bound the request so a hung model cannot freeze the button in
        // `busy` forever (the host also has its own timeout + retry).
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 120000);
        try {
          const res = await fetch('/handoff/write', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, messageId, focus }),
            signal: ac.signal,
          });
          const data = await res.json();
          if (data && data.ok === true) {
            setRel(String(data.rel || ''));
            setAbsPath(String(data.path || ''));
            setState('done');
            // Auto-reset to the initial state after ~2s.
            ctx.timeout(() => setState('idle'), 2000);
          } else {
            setState('error');
            setRel(String((data && data.error) || 'generation failed'));
          }
        } catch (err) {
          setState('error');
          setRel(String((err && err.message) || 'generation failed'));
        } finally {
          clearTimeout(timer);
        }
      };
      let icon;
      if (state === 'done') icon = React.createElement(IconCheckOutline16 || NullIcon);
      else if (state === 'error') icon = React.createElement(IconWarningOutline16 || NullIcon);
      else icon = React.createElement(IconHistory);
      let tip = 'Generate a handoff document for the whole session into the workspace /handoff directory (Alt+click: set next-session focus)';
      if (state === 'done') tip = 'Generated: ' + rel + ' (click to reopen)';
      else if (state === 'error') tip = rel;
      const label = state === 'done' ? 'Open the generated handoff document' : 'Generate handoff document';
      return React.createElement(Tooltip, { label: tip, side: 'bottom' },
        React.createElement('button', {
          type: 'button',
          className: 'dsh-handoff-btn',
          'data-state': state,
          'aria-label': label,
          onClick,
          disabled: state === 'busy',
        }, icon),
      );
    }

    const inject = ['slots', 'timer', 'remote', 'remote.session'];

    function apply(ctx) {
      injectStyle();
      ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register(
        {
          name: 'conversation.chat.assistant-actions',
          id: 'handoff',
          order: 100,
          label: 'Handoff',
        },
        (props) => HandoffButton(props, ctx),
      ));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
