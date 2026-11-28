import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import TranscriptContent from "./TranscriptContent";

afterEach(cleanup);

describe("structured transcript content", () => {
  it("opens nested JSON while preserving exact numbers and the original source", () => {
    const source = '  {"results": [{"id": 9007199254740993, "enabled": true}]}\n';
    const { container } = render(<TranscriptContent text={source} incomplete={false} />);
    const branch = screen.getByRole("button", { name: /"results"/ });
    expect(branch.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(branch);
    fireEvent.click(screen.getByRole("button", { name: /^0:/ }));
    expect(screen.getByText("9007199254740993")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show raw text" }));
    expect(container.querySelector(".transcript-raw")?.textContent).toBe(source);
    expect(screen.queryByRole("button", { name: /"results"/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show structured view" }));
    expect(branch.getAttribute("aria-expanded")).toBe("true");
  });

  it("recognizes JSON Lines after tool metadata and opens records by index", () => {
    const text = 'Chunk ID: test\r\nWall time: 0.1 seconds\r\nOutput:\r\n{"ok":true}\r\n{"ok":false}';
    render(<TranscriptContent text={text} incomplete={false} />);
    expect(screen.getByText(/Chunk ID: test/)).toBeTruthy();
    const records = screen.getByRole("list", { name: "JSON Lines" });
    expect(within(records).getByText("2 records")).toBeTruthy();
    fireEvent.click(within(records).getByRole("button", { name: /^1:/ }));
    expect(within(records).getByText("false")).toBeTruthy();
  });

  it("keeps the prose around a fenced XML tree and renders XML content as text", () => {
    const text = [
      "Response from the tool",
      "~~~xml",
      '<response status="ok"><item><![CDATA[<img src="example">]]></item></response>',
      "~~~",
      "End of response",
    ].join("\n");
    render(<TranscriptContent text={text} incomplete={false} />);
    expect(screen.getByText("Response from the tool")).toBeTruthy();
    expect(screen.getByText("End of response")).toBeTruthy();
    const xml = screen.getByRole("list", { name: "XML" });
    expect(within(xml).getByText("@status:")).toBeTruthy();
    fireEvent.click(within(xml).getByRole("button", { name: /<item>/ }));
    expect(within(xml).getByText('<img src="example">')).toBeTruthy();
    expect(within(xml).queryByRole("img")).toBeNull();
  });

  it.each([
    ['{"partial":', false],
    ["<broken>", false],
    ["<!DOCTYPE config><config/>", false],
    ['{"completeLookingPreview": true}', true],
  ] as const)("keeps %s available as text when it cannot be viewed as a document", (text, incomplete) => {
    const { container } = render(<TranscriptContent text={text} incomplete={incomplete} />);
    expect(container.querySelector("pre")?.textContent).toBe(text);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows another page only on request for wide branches", () => {
    const text = JSON.stringify(Array.from({ length: 101 }, (_, index) => "value " + index));
    render(<TranscriptContent text={text} incomplete={false} />);
    expect(screen.queryByText('"value 100"')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    expect(screen.getByText('"value 100"')).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show .* more/ })).toBeNull();
  });
});
