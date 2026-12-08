import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Markdown, renderInline } from "./markdown";

describe("Markdown renderer", () => {
  it("renders headings, horizontal rules, blockquotes, and paragraphs without pre-wrap distortion", () => {
    const md = [
      "# Main Heading",
      "",
      "First line",
      "second line.",
      "",
      "Hard line  ",
      "after break.",
      "",
      "> Quoted summary with **bold**",
      "> and `inline_code`.",
      "",
      "---",
    ].join("\n");

    const { container } = render(<Markdown text={md} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Main Heading");
    expect(screen.getByText(/First line second line\./)).toBeInTheDocument();
    expect(container.querySelector("blockquote")).toBeInTheDocument();
    expect(container.querySelector("hr")).toBeInTheDocument();
    expect(container.querySelector("br")).toBeInTheDocument();
  });

  it("renders GFM tables with alignment, inline code containing pipes, and formatting", () => {
    const md = [
      "| Symbol | Role | Latency |",
      "| :--- | :---: | ---: |",
      "| `a | b` | **Validator** | 12ms |",
      "| foo_bar | *Middleware* | ~~40ms~~ |",
    ].join("\n");

    const { container } = render(<Markdown text={md} />);
    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(screen.getByText("a | b")).toBeInTheDocument();
    expect(screen.getByText("Validator").tagName).toBe("STRONG");
    expect(screen.getByText("Middleware").tagName).toBe("EM");
    expect(screen.getByText("40ms").tagName).toBe("DEL");
    // snake_case identifier must not be split or italicized.
    expect(screen.getByText("foo_bar")).toBeInTheDocument();
    expect(container.querySelectorAll("em")).toHaveLength(1);
    const ths = Array.from(table!.querySelectorAll("th"));
    expect(ths[1]).toHaveClass("text-center");
    expect(ths[2]).toHaveClass("text-right");
  });

  it("renders fenced code blocks with language badges and nested mixed lists", () => {
    const md = [
      "~~~rust",
      "fn main() {}",
      "~~~",
      "",
      "- Bullet one",
      "  - Nested bullet",
      "1. Ordered first",
      "2. Ordered second",
    ].join("\n");

    const { container } = render(<Markdown text={md} />);
    expect(screen.getByText("rust")).toBeInTheDocument();
    expect(screen.getByText("fn main() {}")).toBeInTheDocument();
    expect(container.querySelectorAll("ul")).toHaveLength(2);
    expect(container.querySelectorAll("ol")).toHaveLength(1);
  });

  it("handles recursive inline formatting, links with parens, and rejects unsafe URLs", () => {
    const { container } = render(
      <p>
        {renderInline(
          "Use **call `check_auth` now**, avoid a * b * c, read [Docs](https://example.com/a_(b)), ignore [bad](javascript:alert(1))."
        )}
      </p>
    );
    expect(container.querySelector("strong")).toHaveTextContent("call check_auth now");
    expect(container.querySelector("strong code")).toHaveTextContent("check_auth");
    // Math expression `a * b * c` must not trigger italic.
    expect(container.querySelector("em")).toBeNull();
    const link = screen.getByRole("link", { name: "Docs" });
    expect(link).toHaveAttribute("href", "https://example.com/a_(b)");
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
  });

  it("delegates mermaid fenced code blocks to renderMermaid when provided and falls back to code block otherwise", () => {
    const md = ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n");

    const { rerender } = render(<Markdown text={md} />);
    expect(screen.getByText("mermaid")).toBeInTheDocument();
    expect(screen.getByText(/flowchart LR/)).toBeInTheDocument();

    const renderMermaid = vi.fn((code: string, key: string) => (
      <div key={key} data-testid="custom-mermaid">
        rendered:{code}
      </div>
    ));
    rerender(<Markdown text={md} renderMermaid={renderMermaid} />);
    expect(renderMermaid).toHaveBeenCalledWith("flowchart LR\n  A --> B", expect.any(String));
    expect(screen.getByTestId("custom-mermaid")).toHaveTextContent("rendered:flowchart LR A --> B");
  });
});
