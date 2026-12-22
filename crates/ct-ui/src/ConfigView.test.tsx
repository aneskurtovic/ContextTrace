import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ConfigView, { samePath, type ConfigRequest } from "./ConfigView";
import { demoConfig } from "./demo";
import { renderMarkdown, withoutFrontmatter } from "./markdownPreview";

// CodeMirror measures layout jsdom does not have; the editor contract is a
// value, a change callback and a read-only flag, which a textarea honours.
vi.mock("./ConfigEditor", () => ({
  CodeEditor: ({ value, onChange, readOnly, label }: { value: string; onChange: (text: string) => void; readOnly: boolean; label: string }) => (
    <textarea aria-label={label} value={value} readOnly={readOnly} onChange={(event) => onChange(event.target.value)} />
  ),
  DiffView: ({ before, after, beforeLabel, afterLabel }: { before: string; after: string; beforeLabel: string; afterLabel: string }) => (
    <div data-testid="diff">
      <pre aria-label={beforeLabel}>{before}</pre>
      <pre aria-label={afterLabel}>{after}</pre>
    </div>
  ),
}));

const PROJECT = "C:\\work\\ContextTrace";
const idle: ConfigRequest = { folder: null, focusPath: null, request: 0 };

beforeEach(async () => {
  demoConfig.reset();
  await demoConfig.purge(null);
});

afterEach(() => cleanup());

function row(name: string) {
  const inventory = within(screen.getByRole("complementary", { name: "Configuration files" }));
  return inventory.findByRole("button", { name: new RegExp(`^(Claude Code|Codex)\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
}

async function openFile(name: string) {
  fireEvent.click(await row(name));
  return screen.findByRole("textbox", { name: `Edit ${name}` }) as Promise<HTMLTextAreaElement>;
}

describe("Config view", () => {
  it("parses the Markdown preview once typing pauses, not on every change", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    const preview = screen.getByRole("article", { name: "Preview" });
    const before = preview.innerHTML;
    fireEvent.change(editor, { target: { value: "# First" } });
    fireEvent.change(editor, { target: { value: "# Second" } });
    expect(editor.value).toBe("# Second");
    expect(preview.innerHTML).toBe(before);
    expect(await within(preview).findByRole("heading", { name: "Second" })).toBeTruthy();
  });

  it("lists the user's files by load time or by scope", async () => {
    render(<ConfigView active request={idle} />);
    const inventory = within(screen.getByRole("complementary", { name: "Configuration files" }));
    expect(await inventory.findByRole("heading", { name: "At startup" })).toBeTruthy();
    expect(inventory.getByRole("heading", { name: "Applied by the CLI" })).toBeTruthy();
    expect(await row("CLAUDE.md")).toBeTruthy();
    // Project files are not part of the global scope.
    expect(inventory.queryByText(".claude/rules/rust.md")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "By scope" }));
    expect(await inventory.findByRole("heading", { name: "User" })).toBeTruthy();
    expect(inventory.queryByRole("heading", { name: "At startup" })).toBeNull();
    // The rules basis names the documentation and the CLIs found.
    expect(await screen.findByText(/Installed: claude 2\.1\.3/)).toBeTruthy();
  });

  it("filters by agent", async () => {
    render(<ConfigView active request={idle} />);
    expect(await row("config.toml")).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Agent" }), { target: { value: "claude-code" } });
    await waitFor(() => expect(screen.queryByText("config.toml")).toBeNull());
    expect(await row("settings.json")).toBeTruthy();
  });

  it("saves only after a review, keeps history, and restores a snapshot", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    const original = editor.value;
    fireEvent.change(editor, { target: { value: `${original}- Keep commits small.\n` } });

    // Nothing is written by editing.
    expect((await demoConfig.read("demo-user-claude")).text).toBe(original);
    fireEvent.click(screen.getByRole("button", { name: "Review and save…" }));
    const review = await screen.findByLabelText("Review changes");
    expect(within(review).getByLabelText("On disk").textContent).toBe(original);
    expect(within(review).getByText(/previous version of every saved file is kept/)).toBeTruthy();
    fireEvent.click(within(review).getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/Saved CLAUDE\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-user-claude")).text).toContain("Keep commits small");

    fireEvent.click(screen.getByRole("button", { name: /^History/ }));
    const history = await screen.findByLabelText("History");
    fireEvent.click(await within(history).findByRole("button", { name: /before edit/ }));
    fireEvent.click(await within(history).findByRole("button", { name: "Restore this version" }));
    expect(await screen.findByText(/Restored CLAUDE\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-user-claude")).text).toBe(original);
    expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).toBe(original);
  });

  it("asks for confirmation of security changes and warns about secrets without blocking", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("settings.json");
    const settings = JSON.parse(editor.value);
    settings.permissions.allow.push("Bash(rm:*)");
    settings.env = { API_KEY: "sk-abcdefghijklmnopqrstuvwxyz012345" };
    fireEvent.change(editor, { target: { value: `${JSON.stringify(settings, null, 2)}\n` } });
    fireEvent.click(screen.getByRole("button", { name: "Review and save…" }));

    const review = await screen.findByLabelText("Review changes");
    expect(within(review).getByText(/Allows Bash\(rm:\*\) without asking/)).toBeTruthy();
    expect(within(review).getByText(/API key on line/)).toBeTruthy();
    // The secret never appears in the warning itself.
    expect(within(review).queryByText(/sk-abcdef/, { selector: "li" })).toBeNull();
    const save = within(review).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(review).getByRole("checkbox", { name: "I understand these changes." }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText(/Saved settings\.json/)).toBeTruthy();
  });

  it("refuses to save a structured file that does not parse", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("settings.json");
    fireEvent.change(editor, { target: { value: "{ \"model\": " } });
    fireEvent.click(screen.getByRole("button", { name: "Review and save…" }));
    const review = await screen.findByLabelText("Review changes");
    expect(within(review).getByRole("alert").textContent).toContain("does not parse");
    expect((within(review).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a conflict when the file changed on disk and can take the disk version", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    fireEvent.change(editor, { target: { value: "mine\n" } });
    demoConfig.touch("demo-user-claude", "theirs\n");
    fireEvent.click(screen.getByRole("button", { name: "Review and save…" }));
    const conflict = await screen.findByLabelText("Changed on disk");
    expect(within(conflict).getByLabelText("On disk now").textContent).toBe("theirs\n");
    expect(within(conflict).getByLabelText("Your version").textContent).toBe("mine\n");
    fireEvent.click(within(conflict).getByRole("button", { name: "Use the version on disk" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).toBe("theirs\n"));
    expect((await demoConfig.read("demo-user-claude")).text).toBe("theirs\n");
  });

  it("reloads an unedited file that changed on disk", async () => {
    render(<ConfigView active request={idle} />);
    await openFile("AGENTS.md");
    demoConfig.touch("demo-codex-agents", "# Changed elsewhere\n");
    expect(await screen.findByText(/changed on disk and was reloaded/, {}, { timeout: 5000 })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Edit AGENTS.md" }) as HTMLTextAreaElement).value).toBe("# Changed elsewhere\n");
  }, 10_000);

  it("opens a requested folder and file, with the effective stack and evidence", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: `${PROJECT}\\CLAUDE.md`, request: 1 }} />);
    const editor = await screen.findByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement;
    expect(editor.value).toContain("Local-first analysis");
    const stack = within(screen.getByRole("complementary", { name: "What loads" }));
    expect(await stack.findByRole("region", { name: "Claude Code stack" })).toBeTruthy();
    // The imported file sits under the file that imports it.
    expect(stack.getByLabelText("imported")).toBeTruthy();
    expect(await stack.findByText(/Recorded in 3 of 7 recent sessions/)).toBeTruthy();
    expect(stack.getByText(/startup, and Codex’s per-file loading, are not recorded/)).toBeTruthy();
    expect(screen.getByLabelText("Budgets").textContent).toContain("project_doc_max_bytes");
    // Frontmatter-free Claude files preview without their HTML comments.
    const preview = screen.getByRole("article", { name: "Preview" });
    expect(preview.querySelector("h1")?.textContent).toBe("ContextTrace");
    expect(preview.textContent).not.toContain("maintainers");
  });

  it("creates a missing file only when saved", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    const inventory = within(screen.getByRole("complementary", { name: "Configuration files" }));
    fireEvent.click(await inventory.findByRole("button", { name: "Create" }));
    const editor = await screen.findByRole("textbox", { name: "Edit CLAUDE.local.md" }) as HTMLTextAreaElement;
    expect(screen.getByText("New file")).toBeTruthy();
    fireEvent.change(editor, { target: { value: "# Notes\n" } });
    expect((await demoConfig.read("demo-project-local")).exists).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Review and save…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create file" }));
    expect(await screen.findByText(/Saved CLAUDE\.local\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-project-local")).text).toBe("# Notes\n");
    await waitFor(() => expect(inventory.queryByRole("button", { name: "Create" })).toBeNull());
  });

  it("starts a new file from a template without writing it", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    fireEvent.click(await screen.findByRole("button", { name: "New file…" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Template" }), { target: { value: "claude-project-skill" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "../escape" } });
    fireEvent.click(screen.getByRole("button", { name: "Start editing" }));
    expect((await screen.findByRole("alert")).textContent).toContain("letters, digits");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "triage" } });
    fireEvent.click(screen.getByRole("button", { name: "Start editing" }));
    const editor = await screen.findByRole("textbox", { name: /^Edit .*SKILL\.md$/ }) as HTMLTextAreaElement;
    expect(editor.value).toContain("name: triage");
    expect(screen.getByRole("button", { name: "Review and save…" })).toBeTruthy();
  });

  it("keeps unsaved edits per file while switching", async () => {
    render(<ConfigView active request={idle} />);
    const first = await openFile("CLAUDE.md");
    fireEvent.change(first, { target: { value: "draft\n" } });
    await openFile("AGENTS.md");
    const back = await openFile("CLAUDE.md");
    expect(back.value).toBe("draft\n");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).not.toBe("draft\n"));
  });

  it("shows app state read-only", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile(".claude.json");
    expect(editor.readOnly).toBe(true);
    expect(screen.getByText(/Read-only: the agent maintains this file itself/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review and save…" })).toBeNull();
  });
});

describe("Markdown preview", () => {
  it("shows raw HTML as text and neither fetches images nor navigates", () => {
    const html = renderMarkdown('# T\n\n<script>alert(1)</script>\n\n![logo](https://example.com/x.png)\n\n[docs](https://example.com) [bad](javascript:alert(1))\n', { stripComments: false });
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.querySelector("script")).toBeNull();
    expect(host.textContent).toContain("<script>alert(1)</script>");
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("[image: logo]");
    expect([...host.querySelectorAll("a")].every((link) => !link.hasAttribute("href"))).toBe(true);
    expect(host.querySelector("a")?.getAttribute("title")).toBe("https://example.com");
  });

  it("drops frontmatter, and comments outside code fences when asked", () => {
    expect(withoutFrontmatter("---\nname: x\n---\nbody")).toBe("body");
    const html = renderMarkdown("a <!-- hidden -->\n\n```\n<!-- kept -->\n```\n", { stripComments: true });
    expect(html).not.toContain("hidden");
    expect(html).toContain("&lt;!-- kept --&gt;");
  });

  it("compares paths without case or slash direction", () => {
    expect(samePath("C:\\Work\\A\\CLAUDE.md", "c:/work/a/CLAUDE.md")).toBe(true);
    expect(samePath("C:/work/a", "C:/work/ab")).toBe(false);
  });
});
