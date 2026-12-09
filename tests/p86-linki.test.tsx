// Paczka 86: linki w treści Markdown (szkic zatwierdzony i wysłany, porównanie, klocek free) otwierają się w nowej karcie; goły adres też jest linkiem.
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "@/lib/markdown";

const html = (t: string) => renderToStaticMarkup(<Markdown text={t} />);

describe("linki w treści", () => {
  it("link Markdown otwiera się w nowej karcie", () => {
    expect(html("Zobacz [ticket](https://app.clickup.com/t/869c75k7t).")).toContain('<a href="https://app.clickup.com/t/869c75k7t" target="_blank" rel="noopener noreferrer">ticket</a>');
  });
  it("goły adres staje się linkiem, bez kropki z końca zdania", () => {
    const h = html("Ticket: https://app.clickup.com/t/869c75k7t. Dalej");
    expect(h).toContain('<a href="https://app.clickup.com/t/869c75k7t" target="_blank" rel="noopener noreferrer">https://app.clickup.com/t/869c75k7t</a>. Dalej');
  });
  it("adres w kodzie, w linku i w nawiasie nie dubluje linków", () => {
    expect(html("`https://a.pl/x`")).not.toContain("<a ");
    expect(html("[a](https://a.pl/x)").match(/<a /g)).toHaveLength(1);
    expect(html("(https://a.pl/x)")).toContain('(<a href="https://a.pl/x"');
  });
  it("adres z niebezpiecznym schematem zostaje tekstem", () => {
    expect(html("[x](javascript:alert(1))")).not.toContain("<a ");
  });
  it("wzmianka osoby dalej działa obok adresu", () => {
    const h = html("<@slack:U1|Jan Kowalski> https://a.pl/b_c");
    expect(h).toContain("mention-tag");
    expect(h).toContain('href="https://a.pl/b_c"');
  });
});
