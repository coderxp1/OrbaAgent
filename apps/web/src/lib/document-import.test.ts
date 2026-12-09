import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { ImportParseError, parseImportFile } from "./document-import";

const enc = (s: string) => new TextEncoder().encode(s);

describe("CSV parsing", () => {
  it("parses quoted fields with commas and newlines", () => {
    const { files } = parseImportFile("data.csv", enc('a,b\n"hello, world","line1\nline2"\n1,2'));
    expect(files).toHaveLength(1);
    expect(files[0].format).toBe("csv");
    expect(files[0].stats).toEqual({ rows: 3, columns: 2 });
    expect(files[0].text).toContain('"hello, world"');
  });

  it("rejects ragged CSV rows", () => {
    expect(() => parseImportFile("bad.csv", enc("a,b\n1,2,3"))).toThrowError(/row 2 has 3 columns/);
  });

  it("rejects unterminated quotes", () => {
    expect(() => parseImportFile("bad.csv", enc('a\n"oops'))).toThrowError(ImportParseError);
  });
});

describe("text, markdown, HTML, JSON, notebooks", () => {
  it("passes text and markdown through", () => {
    expect(parseImportFile("n.md", enc("# Hi")).files[0].text).toBe("# Hi");
    expect(parseImportFile("n.txt", enc("plain")).files[0].format).toBe("txt");
  });

  it("reduces HTML to text and drops scripts", () => {
    const html = "<html><head><style>.x{}</style></head><body><h1>Title</h1><script>evil()</script><p>Hello &amp; welcome</p></body></html>";
    const { files } = parseImportFile("page.html", enc(html));
    expect(files[0].text).toContain("Title");
    expect(files[0].text).toContain("Hello & welcome");
    expect(files[0].text).not.toContain("evil");
  });

  it("validates JSON and rejects invalid JSON", () => {
    expect(parseImportFile("d.json", enc('{"a":1}')).files[0].format).toBe("json");
    expect(() => parseImportFile("d.json", enc("{nope"))).toThrowError(/invalid JSON/);
  });

  it("extracts notebook cell sources", () => {
    const nb = JSON.stringify({
      cells: [
        { cell_type: "code", source: ["print(1)\n"] },
        { cell_type: "markdown", source: "# Notes" },
      ],
    });
    const { files } = parseImportFile("nb.ipynb", enc(nb));
    expect(files[0].stats.cells).toBe(2);
    expect(files[0].text).toContain("print(1)");
    expect(files[0].text).toContain("# Notes");
  });
});

describe("OOXML parsing (real ZIP+XML extraction, no new dependency)", () => {
  it("extracts DOCX paragraph text", () => {
    const docx = zipSync({
      "word/document.xml": strToU8(
        `<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t> world</w:t></w:r></w:p><w:p><w:r><w:t>Second &amp; final</w:t></w:r></w:p></w:body></w:document>`,
      ),
    });
    const { files } = parseImportFile("report.docx", docx);
    expect(files[0].text).toBe("Hello world\nSecond & final");
    expect(files[0].stats.paragraphs).toBe(2);
  });

  it("rejects a ZIP masquerading as DOCX", () => {
    const notDocx = zipSync({ "readme.txt": strToU8("hi") });
    expect(() => parseImportFile("fake.docx", notDocx)).toThrowError(/not a Word document/);
  });

  it("extracts XLSX shared strings and inline values as rows", () => {
    const xlsx = zipSync({
      "xl/sharedStrings.xml": strToU8(
        `<sst><si><t>Name</t></si><si><t>Alice</t></si></sst>`,
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>42</v></c></row><row><c t="s"><v>1</v></c><c><v>7</v></c></row></sheetData></worksheet>`,
      ),
    });
    const { files } = parseImportFile("book.xlsx", xlsx);
    expect(files[0].text).toContain("Name,42");
    expect(files[0].text).toContain("Alice,7");
    expect(files[0].stats.rows).toBe(2);
  });

  it("extracts PPTX slide text in slide order", () => {
    const pptx = zipSync({
      "ppt/slides/slide2.xml": strToU8(`<p:sld><a:t>Second slide</a:t></p:sld>`),
      "ppt/slides/slide1.xml": strToU8(`<p:sld><a:t>First slide</a:t><a:t>Subtitle</a:t></p:sld>`),
    });
    const { files } = parseImportFile("deck.pptx", pptx);
    expect(files[0].stats.slides).toBe(2);
    expect(files[0].text.indexOf("First slide")).toBeLessThan(files[0].text.indexOf("Second slide"));
    expect(files[0].text).toContain("Subtitle");
  });
});

describe("ZIP archives", () => {
  it("imports supported entries and skips unsupported ones", () => {
    const zip = zipSync({
      "docs/a.csv": strToU8("x,y\n1,2"),
      "img/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    const { files } = parseImportFile("bundle.zip", zip);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("docs/a.csv");
  });

  it("rejects path traversal entries", () => {
    const zip = zipSync({ "../evil.csv": strToU8("a\n1") });
    expect(() => parseImportFile("evil.zip", zip)).toThrowError(/unsafe entry path/);
  });

  it("rejects nested ZIP archives", () => {
    const inner = zipSync({ "a.txt": strToU8("hi") });
    const outer = zipSync({ "inner.zip": inner });
    expect(() => parseImportFile("outer.zip", outer)).toThrowError(/nested ZIP/);
  });
});

describe("honest rejection of unsupported formats", () => {
  it("rejects PDF instead of pretending to parse it", () => {
    expect(() => parseImportFile("doc.pdf", enc("%PDF-1.7 fake"))).toThrowError(/unsupported format/);
  });

  it("rejects legacy Office and tar.gz", () => {
    expect(() => parseImportFile("old.doc", enc("x"))).toThrowError(/unsupported format/);
    expect(() => parseImportFile("a.tar.gz", enc("x"))).toThrowError(/unsupported format/);
  });

  it("rejects invalid UTF-8 text files", () => {
    expect(() => parseImportFile("bin.txt", new Uint8Array([0xff, 0xfe, 0x00]))).toThrowError(/not valid UTF-8/);
  });
});
