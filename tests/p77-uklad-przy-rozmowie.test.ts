// Zadanie „Układ kartki przy otwartej rozmowie”: klasa panelu rozmowy jest częścią className .app (renderuje ją React),
// więc otwarcie kartki kroku (klasa „haspanel”) nie zdejmuje już „chat-side” i kartka zawsze stoi obok rozmowy.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { appClass } from "../src/lib/chat-side";

describe("p77: układ kartki przy otwartej rozmowie", () => {
  it("klasa .app łączy tryb rozmowy i otwartą kartkę w każdej kolejności", () => {
    expect(appClass("side", "haspanel")).toBe("app chat-side haspanel");
    expect(appClass("dock", "haspanel")).toBe("app chat-dock haspanel");
    expect(appClass(null, "haspanel")).toBe("app haspanel");
    expect(appClass("side", null)).toBe("app chat-side");
    expect(appClass(null)).toBe("app");
  });
  it("Dock nie dopisuje klas do DOM ręcznie (React nadpisywał je przy zmianie className)", () => {
    const src = readFileSync("src/components/canvas/widgets.tsx", "utf8");
    expect(src).not.toMatch(/classList\.(toggle|add)\("chat-(side|dock)"/);
    for (const f of ["src/components/canvas/TaskCanvas.tsx", "src/components/canvas/Board.tsx"]) {
      expect(readFileSync(f, "utf8")).toMatch(/className=\{appClass\(chatMode/);
    }
  });
});
