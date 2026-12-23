/**
 * User-facing notifications for this extension, via Pi's `ctx.ui.notify`.
 *
 * `notify` is fire-and-forget and is rendered by Pi itself (a toast in the
 * TUI, an `extension_ui_request` in RPC mode), so it does not write over
 * the UI the way `console.error` did. It is only available when
 * `ctx.hasUI` is true (TUI and RPC modes); in print/JSON modes the
 * notifier is a no-op. Notification failures are swallowed so a UI
 * problem can never break skill discovery.
 */

export type NotifyType = "info" | "warning" | "error";

export type NotifyFn = (message: string, type?: NotifyType) => void;

export const noopNotify: NotifyFn = () => {};

export function makeNotifier(ctx: {
	hasUI: boolean;
	ui: { notify: (message: string, type?: NotifyType) => void };
}): NotifyFn {
	if (!ctx.hasUI) return noopNotify;
	return (message, type = "info") => {
		try {
			ctx.ui.notify(`[pi-mcp-skills] ${message}`, type);
		} catch {
			// Notifications are best-effort diagnostics.
		}
	};
}