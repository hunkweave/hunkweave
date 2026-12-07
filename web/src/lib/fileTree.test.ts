import { describe, expect, it } from "vitest";
import { buildFileTree, type FolderNode } from "./fileTree";

interface TestItem {
  repo: string;
  path: string;
}

describe("buildFileTree", () => {
  it("compacts single-child folders and collects leaf files per subtree", () => {
    const items: TestItem[] = [
      { repo: "web", path: "src/components/map/SystemMap.tsx" },
      { repo: "web", path: "src/components/ui/Icons.tsx" },
      { repo: "web", path: "package.json" },
    ];

    const tree = buildFileTree(
      items,
      (i) => i.repo,
      (i) => i.path,
      false
    );

    expect(tree).toHaveLength(2);
    const compacted = tree[0] as FolderNode<TestItem>;
    expect(compacted.kind).toBe("folder");
    expect(compacted.name).toBe("src/components");
    expect(compacted.files).toHaveLength(2);
    expect(tree[1].kind).toBe("file");
    expect(tree[1].name).toBe("package.json");
  });

  it("preserves separate top-level repo roots in multi-repo mode without compacting across repo boundary", () => {
    const items: TestItem[] = [
      { repo: "api", path: "src/main.rs" },
      { repo: "web", path: "src/App.tsx" },
    ];

    const tree = buildFileTree(
      items,
      (i) => i.repo,
      (i) => i.path,
      true
    );

    expect(tree).toHaveLength(2);
    expect(tree.map((n) => n.name)).toEqual(["api", "web"]);
    expect((tree[0] as FolderNode<TestItem>).isRepoRoot).toBe(true);
  });
});
