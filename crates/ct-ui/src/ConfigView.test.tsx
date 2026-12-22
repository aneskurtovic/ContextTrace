import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ConfigView, { type ConfigRequest } from "./ConfigView";
import { describeChange } from "./configDiff";
import { memoryProject, samePath, withImport } from "./configFiles";
import { summarise } from "./configSummary";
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
  window.localStorage.clear();
  demoConfig.reset();
  await demoConfig.purge(null);
});

afterEach(() => cleanup());

const list = () => within(screen.getByRole("complementary", { name: "Configuration files" }));

function row(name: string) {
  return list().findByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.])`) });
}

/** Opens a file as text; files open for reading first. */
async function openFile(name: string) {
  fireEvent.click(await row(name));
  await screen.findByRole("heading", { name, level: 2 });
  const edit = screen.queryByRole("button", { name: /^(Edit|Text)$/ });
  if (edit) fireEvent.click(edit);
  return screen.findByRole("textbox", { name: `Edit ${name}` }) as Promise<HTMLTextAreaElement>;
}

const useCodex = () => fireEvent.click(screen.getByRole("button", { name: "Codex" }));
const review = () => fireEvent.click(screen.getByRole("button", { name: "Review changes" }));

describe("Config view", () => {
  it("parses the Markdown preview once typing pauses, not on every change", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
    const preview = screen.getByRole("article", { name: "Preview" });
    const before = preview.innerHTML;
    fireEvent.change(editor, { target: { value: "# First" } });
    fireEvent.change(editor, { target: { value: "# Second" } });
    expect(editor.value).toBe("# Second");
    expect(preview.innerHTML).toBe(before);
    expect(await within(preview).findByRole("heading", { name: "Second" })).toBeTruthy();
  });

  it("lists files by name, and groups, sorts and shows what the person asks for", async () => {
    const view = render(<ConfigView active request={idle} />);
    expect(await list().findByRole("button", { name: /^Instructions/ })).toBeTruthy();
    expect((await row("CLAUDE.md")).textContent).toBe("CLAUDE.md All projects");
    // Skills start closed and are called by name, not by path.
    expect(list().queryByRole("button", { name: /^review/ })).toBeNull();
    fireEvent.click(list().getByRole("button", { name: /^Skills/ }));
    expect(await row("review")).toBeTruthy();
    expect(list().queryByText("CHECKLIST.md")).toBeNull();
    // Project files are not listed without a project.
    expect(list().queryByText("rust.md")).toBeNull();

    fireEvent.click(list().getByRole("button", { name: "View" }));
    fireEvent.change(list().getByRole("combobox", { name: "Group by" }), { target: { value: "when" } });
    expect(list().getByRole("button", { name: /^At the start/ })).toBeTruthy();
    expect(list().queryByRole("button", { name: /^Instructions/ })).toBeNull();
    fireEvent.click(list().getByRole("checkbox", { name: "Path under the name" }));
    expect(list().getByText("~/.claude/CLAUDE.md")).toBeTruthy();
    fireEvent.click(list().getByRole("checkbox", { name: "Files inside skills" }));
    expect(list().getByText("CHECKLIST.md")).toBeTruthy();

    // The choices are kept for the next visit.
    view.unmount();
    render(<ConfigView active request={idle} />);
    expect(await list().findByText("~/.claude/CLAUDE.md")).toBeTruthy();
  });

  it("finds files by name or path, including ones the list leaves out", async () => {
    render(<ConfigView active request={idle} />);
    await row("CLAUDE.md");
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a file" }), { target: { value: "checklist" } });
    expect(await row("CHECKLIST.md")).toBeTruthy();
    expect(list().queryByText("CLAUDE.md")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a file" }), { target: { value: "zzz" } });
    expect(list().getByText("No file has that name.")).toBeTruthy();
  });

  it("shows one agent at a time", async () => {
    render(<ConfigView active request={idle} />);
    await row("settings.json");
    expect(list().queryByText("config.toml")).toBeNull();
    useCodex();
    expect(await row("config.toml")).toBeTruthy();
    expect(list().queryByText("settings.json")).toBeNull();
  });

  it("sorts and filters every file in a table", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    await list().findByText("rust.md");
    fireEvent.click(list().getByRole("button", { name: /^All files/ }));
    const names = () => within(screen.getByRole("table")).getAllByRole("rowheader").map((cell) => cell.querySelector("button")!.textContent);
    fireEvent.click(screen.getByRole("button", { name: /^File/ }));
    expect(screen.getByRole("columnheader", { name: /^File/ }).getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual([...names()].sort((a, b) => (a!.toLowerCase() < b!.toLowerCase() ? -1 : 1)));
    fireEvent.change(screen.getByRole("combobox", { name: "Type" }), { target: { value: "Rule" } });
    expect(names()).toEqual(["rust.md"]);
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "rust.md" }));
    expect(await screen.findByRole("heading", { name: "rust.md", level: 2 })).toBeTruthy();
  });

  it("offers the line that makes Claude read AGENTS.md, and saves it only after a review", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    expect(await screen.findByText("AGENTS.md is not being read")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add the line" }));
    const editor = await screen.findByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement;
    expect(editor.value.startsWith("# ContextTrace\n\n@AGENTS.md\n\nLocal-first")).toBe(true);
    expect((await demoConfig.read("demo-project-claude")).text).not.toContain("@AGENTS.md");
    review();
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await screen.findByText("Saved CLAUDE.md.");
    fireEvent.click(list().getByRole("button", { name: "Overview" }));
    await waitFor(() => expect(screen.queryByText("AGENTS.md is not being read")).toBeNull());
  });

  it("undoes a save", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    const original = editor.value;
    fireEvent.change(editor, { target: { value: "oops\n" } });
    review();
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("CLAUDE.md is back to how it was.")).toBeTruthy();
    expect((await demoConfig.read("demo-user-claude")).text).toBe(original);
  });

  it("reads settings as plain rows", async () => {
    render(<ConfigView active request={idle} />);
    fireEvent.click(await row("settings.json"));
    const summary = await screen.findByLabelText("Summary");
    expect(within(summary).getByText("Allowed without asking")).toBeTruthy();
    expect(within(summary).getByText("Edit: cargo fmt")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Edit settings.json" })).toBeNull();
  });

  it("saves only after a review, keeps history, and restores a snapshot", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    const original = editor.value;
    fireEvent.change(editor, { target: { value: `${original}- Keep commits small.\n` } });

    // Nothing is written by editing.
    expect((await demoConfig.read("demo-user-claude")).text).toBe(original);
    review();
    const panel = await screen.findByLabelText("Review changes");
    expect(within(panel).getByLabelText("On disk").textContent).toBe(original);
    expect(within(panel).getByText(/previous version of every saved file is kept/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/Saved CLAUDE\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-user-claude")).text).toContain("Keep commits small");

    fireEvent.click(screen.getByRole("button", { name: /^History/ }));
    const history = await screen.findByLabelText("History");
    fireEvent.click(await within(history).findByRole("button", { name: /before edit/ }));
    fireEvent.click(await within(history).findByRole("button", { name: "Restore this version" }));
    expect(await screen.findByText(/Restored CLAUDE\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-user-claude")).text).toBe(original);
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).toBe(original);
  });

  it("asks for confirmation of security changes and warns about secrets without blocking", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("settings.json");
    const settings = JSON.parse(editor.value);
    settings.permissions.allow.push("Bash(rm:*)");
    settings.env = { API_KEY: "sk-abcdefghijklmnopqrstuvwxyz012345" };
    fireEvent.change(editor, { target: { value: `${JSON.stringify(settings, null, 2)}\n` } });
    review();

    const panel = await screen.findByLabelText("Review changes");
    expect(within(panel).getByText(/Allows Bash\(rm:\*\) without asking/)).toBeTruthy();
    expect(within(panel).getByText(/API key on line/)).toBeTruthy();
    // The secret never appears in the warning itself.
    expect(within(panel).queryByText(/sk-abcdef/, { selector: "li" })).toBeNull();
    // The button itself names what is being accepted.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow and save" }));
    expect(await screen.findByText(/Saved settings\.json/)).toBeTruthy();
  });

  it("refuses to save a structured file that does not parse", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("settings.json");
    fireEvent.change(editor, { target: { value: "{ \"model\": " } });
    review();
    const panel = await screen.findByLabelText("Review changes");
    expect(within(panel).getByRole("alert").textContent).toContain("does not parse");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a conflict when the file changed on disk and can take the disk version", async () => {
    render(<ConfigView active request={idle} />);
    const editor = await openFile("CLAUDE.md");
    fireEvent.change(editor, { target: { value: "mine\n" } });
    demoConfig.touch("demo-user-claude", "theirs\n");
    review();
    const conflict = await screen.findByLabelText("Changed on disk");
    expect(within(conflict).getByLabelText("On disk now").textContent).toBe("theirs\n");
    expect(within(conflict).getByLabelText("Your version").textContent).toBe("mine\n");
    fireEvent.click(within(conflict).getByRole("button", { name: "Use the version on disk" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).toBe("theirs\n"));
    expect((await demoConfig.read("demo-user-claude")).text).toBe("theirs\n");
  });

  it("reloads an unedited file that changed on disk", async () => {
    render(<ConfigView active request={idle} />);
    useCodex();
    await openFile("AGENTS.md");
    demoConfig.touch("demo-codex-agents", "# Changed elsewhere\n");
    expect(await screen.findByText(/changed on disk and was reloaded/, {}, { timeout: 5000 })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Edit AGENTS.md" }) as HTMLTextAreaElement).value).toBe("# Changed elsewhere\n");
  }, 10_000);

  it("opens a requested file in its folder, and shows what is read there with evidence", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: `${PROJECT}\\CLAUDE.md`, request: 1 }} />);
    expect(await screen.findByRole("heading", { name: "CLAUDE.md", level: 2 })).toBeTruthy();
    // Claude files preview without their HTML comments.
    const preview = screen.getByRole("article", { name: "Preview" });
    expect(preview.querySelector("h1")?.textContent).toBe("ContextTrace");
    expect(preview.textContent).not.toContain("maintainers");

    fireEvent.click(list().getByRole("button", { name: "Overview" }));
    const order = within(await screen.findByRole("region", { name: "What Claude Code reads, in order" }));
    // The imported file sits under the file that imports it.
    expect(order.getByLabelText("imported").parentElement?.textContent).toContain("architecture.md");
    expect(screen.getByText(/HTML comments are stripped/)).toBeTruthy();
    fireEvent.click(order.getByRole("button", { name: /^1 skill/ }));
    fireEvent.click(await row("review"));
    expect(await screen.findByText(/Recorded in 3 of 7 recent sessions/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "CHECKLIST.md" })).toBeTruthy();
    useCodex();
    expect(await screen.findByText("project_doc_max_bytes")).toBeTruthy();
  });

  it("creates a missing file only when saved", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    fireEvent.click(await list().findByRole("button", { name: "CLAUDE.local.md Create" }));
    const editor = await screen.findByRole("textbox", { name: "Edit CLAUDE.local.md" }) as HTMLTextAreaElement;
    expect(screen.getByText("Not created yet")).toBeTruthy();
    fireEvent.change(editor, { target: { value: "# Notes\n" } });
    expect((await demoConfig.read("demo-project-local")).exists).toBe(false);
    review();
    fireEvent.click(await screen.findByRole("button", { name: "Create file" }));
    expect(await screen.findByText(/Saved CLAUDE\.local\.md/)).toBeTruthy();
    expect((await demoConfig.read("demo-project-local")).text).toBe("# Notes\n");
    await waitFor(() => expect(list().queryByText("Create")).toBeNull());
  });

  it("starts a new file from a template without writing it", async () => {
    render(<ConfigView active request={{ folder: PROJECT, focusPath: null, request: 1 }} />);
    await list().findByText("rust.md");
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Project skill/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "../escape" } });
    fireEvent.click(screen.getByRole("button", { name: "Start writing" }));
    expect((await screen.findByRole("alert")).textContent).toContain("letters, digits");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "triage" } });
    fireEvent.click(screen.getByRole("button", { name: "Start writing" }));
    const editor = await screen.findByRole("textbox", { name: "Edit triage" }) as HTMLTextAreaElement;
    expect(editor.value).toContain("name: triage");
    expect(screen.getByRole("button", { name: "Review changes" })).toBeTruthy();
    // The draft stays in the list, and discarding it leaves nothing behind.
    fireEvent.click(list().getByRole("button", { name: /^Skills/ }));
    expect((await row("triage")).textContent).toContain("Unsaved");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(list().queryByText("triage")).toBeNull());
  });

  it("keeps unsaved edits per file while switching", async () => {
    render(<ConfigView active request={idle} />);
    const first = await openFile("CLAUDE.md");
    fireEvent.change(first, { target: { value: "draft\n" } });
    await openFile("settings.json");
    const back = await openFile("CLAUDE.md");
    expect(back.value).toBe("draft\n");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Edit CLAUDE.md" }) as HTMLTextAreaElement).value).not.toBe("draft\n"));
  });

  it("shows app state read-only", async () => {
    render(<ConfigView active request={idle} />);
    fireEvent.click(await list().findByRole("button", { name: /^Managed for you/ }));
    const editor = await openFile(".claude.json");
    expect(editor.readOnly).toBe(true);
    expect(screen.getByText(/Read-only: the agent maintains this file itself/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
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

describe("Config helpers", () => {
  it("adds an import below the title once", () => {
    const once = withImport("# Notes\nBody\n", "AGENTS.md");
    expect(once).toBe("# Notes\n\n@AGENTS.md\n\nBody\n");
    expect(withImport(once, "AGENTS.md")).toBe(once);
    expect(withImport("Body\n", "AGENTS.md")).toBe("@AGENTS.md\n\nBody\n");
  });

  it("names the project a memory file belongs to", () => {
    const memory = (folder: string) => `C:\\Users\\dev\\.claude\\projects\\${folder}\\memory\\MEMORY.md`;
    const projects = [{ key: "a", label: "a", path: "C:\\Users\\dev\\src\\my.app" }] as unknown as Parameters<typeof memoryProject>[1];
    expect(memoryProject(memory("C--Users-dev-src-my-app"), projects)).toBe("my.app");
    expect(memoryProject(memory("C--Users-dev-src-Other-Repo"), projects)).toBe("Other-Repo");
    expect(memoryProject(memory("C--Users-dev-src-Other-Repo"), [])).toBe("src-Other-Repo");
    expect(memoryProject(memory("D--work-thing"), projects)).toBe("D--work-thing");
  });

  it("counts changed lines", () => {
    expect(describeChange("a\nb\nc\n", "a\nx\ny\nc\n")).toBe("2 lines added, 1 line removed");
    expect(describeChange("a\nb\n", "a\nn\nb\n")).toBe("1 line added");
    expect(describeChange("a\n", "a\n")).toBe("No changes");
  });

  it("summarises settings without showing environment values", () => {
    const rows = summarise(JSON.stringify({ env: { API_KEY: "sk-secret" }, permissions: { deny: ["Read(./.env)"] } }), "json");
    expect(rows).toEqual([{ label: "Environment variables", lines: ["API_KEY"] }, { label: "Always blocked", lines: ["Read(./.env)"] }]);
    expect(summarise("{", "json")).toBeNull();
    const toml = summarise('model = "gpt"\nnotify = [\n  "a = b",\n]\n[mcp_servers.docs]\ncommand = "docs-mcp"\nenv = { KEY = "sk-secret" }\n[mcp_servers.docs.env]\nTOKEN = "sk-secret"\n', "toml");
    expect(toml).toEqual([
      { label: "Model", lines: ["gpt"] },
      { label: "notify", lines: ["…"] },
      { label: "MCP server docs", lines: ["command: docs-mcp", "env"] },
      { label: "mcp_servers.docs.env", lines: ["TOKEN"] },
    ]);
  });
});
