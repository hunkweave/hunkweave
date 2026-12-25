import type { RepoSummary } from "../../types/start";
import { Dialog } from "../ui/Dialog";

export interface GroupDialogProps {
  open: boolean;
  repos: RepoSummary[];
  groupName: string;
  groupPaths: string[];
  groupError: string | null;
  onNameChange: (value: string) => void;
  onPathsChange: (paths: string[]) => void;
  onSave: () => void;
  onClose: () => void;
}

/** Modal dialog for naming and selecting repositories in a new workspace group. */
export function GroupDialog({
  open,
  repos,
  groupName,
  groupPaths,
  groupError,
  onNameChange,
  onPathsChange,
  onSave,
  onClose,
}: GroupDialogProps) {
  return (
    <Dialog open={open} label="New group" onClose={onClose} className="!w-[28rem]">
      <form
        className="space-y-3 p-4 text-xs"
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        <h1 className="text-sm font-semibold text-slate-900">New group</h1>
        <input
          aria-label="Group name"
          autoFocus
          value={groupName}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="e.g. Backend + Web"
          className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
        />
        <ul className="space-y-1">
          {repos.map((r) => (
            <li key={r.path}>
              <label className="inline-flex items-center gap-1.5 text-slate-800">
                <input
                  type="checkbox"
                  checked={groupPaths.includes(r.path)}
                  onChange={(e) =>
                    onPathsChange(
                      e.target.checked ? [...groupPaths, r.path] : groupPaths.filter((p) => p !== r.path)
                    )
                  }
                />
                <span className="font-mono">{r.name}</span>
              </label>
            </li>
          ))}
        </ul>
        {groupError && (
          <p role="alert" className="text-rose-700">
            {groupError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-700 hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!groupName.trim() || groupPaths.length === 0}
            className="rounded bg-[var(--hw-accent)] px-2.5 py-0.5 font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
          >
            Save group
          </button>
        </div>
      </form>
    </Dialog>
  );
}
