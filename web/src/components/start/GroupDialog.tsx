import type { RepoSummary } from "../../types/start";
import { Button, Checkbox, Dialog, InlineAlert, Input } from "../ui";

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
        className="space-y-3 p-4 text-xs text-[var(--hw-text)]"
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        <h1 className="text-sm font-semibold text-[var(--hw-text)]">New group</h1>
        <Input
          aria-label="Group name"
          autoFocus
          value={groupName}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="e.g. Backend + Web"
          className="w-full"
        />
        <ul className="space-y-1.5">
          {repos.map((r) => (
            <li key={r.path}>
              <Checkbox
                checked={groupPaths.includes(r.path)}
                label={<span className="font-mono">{r.name}</span>}
                onChange={(e) =>
                  onPathsChange(
                    e.target.checked ? [...groupPaths, r.path] : groupPaths.filter((p) => p !== r.path)
                  )
                }
              />
            </li>
          ))}
        </ul>
        {groupError && <InlineAlert tone="danger">{groupError}</InlineAlert>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={!groupName.trim() || groupPaths.length === 0}
          >
            Save group
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
