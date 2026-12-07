import { Dialog } from "../ui/Dialog";

const SHORTCUTS: Array<[string, string]> = [
  ["j / k", "Next / previous hunk"],
  ["] / [", "Next / previous chapter"],
  ["r", "Mark hunk reviewed and jump to the next unreviewed one"],
  ["u", "Jump to the next unreviewed hunk"],
  ["n", "Add a note on the active hunk"],
  ["e", "Explain the selection (or the active hunk)"],
  ["s", "Switch unified / split diff"],
  ["b", "Show or hide the navigation sidebar"],
  ["h", "Hide or show reviewed hunks"],
  ["m", "Show or hide the system map"],
  ["Shift+M", "Map only: the map fills the page"],
  ["?", "This help"],
];

export interface ShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

/** Modal dialog listing keyboard shortcuts available in the review cockpit. */
export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  return (
    <Dialog open={open} label="Keyboard shortcuts" onClose={onClose} className="!w-[26rem]">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
        <h1 className="text-sm font-semibold text-slate-900">Keyboard shortcuts</h1>
        <button
          type="button"
          autoFocus
          onClick={onClose}
          className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-100"
        >
          Close
        </button>
      </div>
      <dl className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1.5 p-4 text-xs">
        {SHORTCUTS.map(([keys, label]) => (
          <div key={keys} className="contents">
            <dt>
              <kbd className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-slate-800">{keys}</kbd>
            </dt>
            <dd className="text-slate-700">{label}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
