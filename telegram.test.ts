import { describe, expect, test } from "bun:test";
import { chunkText, markdownToHtml, splitHtml, CHUNK_LIMIT } from "./telegram.ts";

// No output chunk may exceed Telegram's 4096 cap or carry unbalanced tags.
function assertChunksBalancedAndCapped(chunks: string[]): void {
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(4096);
    const stack: string[] = [];
    for (const match of chunk.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
      if (match[1]) {
        expect(stack.pop()).toBe(match[2]);
      } else {
        stack.push(match[2] ?? "");
      }
    }
    expect(stack).toEqual([]);
  }
}

describe("markdownToHtml", () => {
  test("escapes html in issue-like text", () => {
    expect(markdownToHtml('<img onerror="x"> & <b>')).toBe(
      "&lt;img onerror=&quot;x&quot;&gt; &amp; &lt;b&gt;",
    );
  });

  test("renders headings, bold, code, links", () => {
    expect(markdownToHtml("## Title")).toBe("<b>Title</b>");
    expect(markdownToHtml("a **b** c")).toBe("a <b>b</b> c");
    expect(markdownToHtml("use `x**y**`")).toBe("use <code>x**y**</code>");
    expect(markdownToHtml("[a](https://b.example)")).toBe('<a href="https://b.example">a</a>');
  });

  test("renders tables as aligned pre blocks", () => {
    expect(markdownToHtml("| a | b |\n| --- | --- |\n| 1 | 2 |")).toBe("<pre>a  b\n1  2</pre>");
  });

  test("escapes quotes inside link urls (F2)", () => {
    expect(markdownToHtml('[x](https://a.com/?q="1)')).toBe(
      '<a href="https://a.com/?q=&quot;1">x</a>',
    );
  });

  test("keeps one level of balanced parens in link urls (F3)", () => {
    expect(markdownToHtml("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))")).toBe(
      '<a href="https://en.wikipedia.org/wiki/Foo_(bar)">Foo</a>',
    );
  });

  test("literal NUL bytes do not spoof code-span placeholders (F4)", () => {
    expect(markdownToHtml("plain\u00009\u0000")).toBe("plain9");
    expect(markdownToHtml("`SECRET` tail \u00000\u0000 end")).toBe(
      "<code>SECRET</code> tail 0 end",
    );
  });
});

describe("splitHtml / chunkText", () => {
  test("oversized link near the limit stays balanced (F5a)", () => {
    const html = markdownToHtml("[t](http://e/" + "a".repeat(3978) + ")");
    const chunks = chunkText(html);
    assertChunksBalancedAndCapped(chunks);
    expect(chunks.join("")).toContain("http://e/");
  });

  test("link with a >4KB url is not silently dropped (F5b)", () => {
    const html = markdownToHtml("see [docs](https://ex.com/" + "a".repeat(4100) + ") end");
    const chunks = chunkText(html);
    assertChunksBalancedAndCapped(chunks);
    expect(chunks.join("")).toContain("https://ex.com/");
  });

  test("single blank line between two pre blocks is not doubled (F6)", () => {
    const html = markdownToHtml("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\ncode\n```");
    const chunks = chunkText(html);
    expect(chunks.join("")).toBe("<pre>a  b\n1  2</pre>\n\n<pre>code</pre>");
  });

  test("oversized pre is re-wrapped into balanced chunks", () => {
    const html = markdownToHtml("```\n" + "x".repeat(9000) + "\n```");
    const chunks = chunkText(html);
    assertChunksBalancedAndCapped(chunks);
    expect(chunks.join("").length).toBeGreaterThanOrEqual(9000);
  });

  test("property: fuzz corpus stays capped and balanced", () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const words = ["plain ", "**bold** ", "`code` ", "[l](https://e.example/x) ", "a".repeat(60) + " ", "\n", "| c | d |\n"];
    for (let doc = 0; doc < 200; doc++) {
      let md = "";
      for (let line = 0; line < rand(30) + 1; line++) {
        for (let w = 0; w < rand(12); w++) md += words[rand(words.length)];
        md += "\n";
      }
      assertChunksBalancedAndCapped(chunkText(markdownToHtml(md)));
    }
  });

  test("splitHtml keeps every part within the limit", () => {
    for (const part of splitHtml("<b>" + "x".repeat(12000) + "</b>", 100)) {
      expect(part.length).toBeLessThanOrEqual(100);
    }
  });

  test("CHUNK_LIMIT headroom stays under Telegram's 4096", () => {
    expect(CHUNK_LIMIT).toBeLessThanOrEqual(4096);
  });
});
