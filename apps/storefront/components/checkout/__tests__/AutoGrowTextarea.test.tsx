import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AutoGrowTextarea } from "../AutoGrowTextarea";

describe("AutoGrowTextarea (all checkout address fields)", () => {
  it("keeps the manual vertical resize handle", () => {
    render(<AutoGrowTextarea aria-label="address" rows={2} />);
    expect(screen.getByLabelText("address").style.resize).toBe("vertical");
  });

  it("auto-grows to content height on input", () => {
    render(<AutoGrowTextarea aria-label="address" rows={2} />);
    const el = screen.getByLabelText("address") as HTMLTextAreaElement;
    Object.defineProperty(el, "scrollHeight", { value: 180, configurable: true });
    fireEvent.input(el, { target: { value: "line1\nline2\nline3" } });
    expect(el.style.height).toBe("180px");
  });

  it("never shrinks below a manually dragged height", () => {
    render(<AutoGrowTextarea aria-label="address" rows={2} />);
    const el = screen.getByLabelText("address") as HTMLTextAreaElement;
    Object.defineProperty(el, "offsetHeight", { value: 220, configurable: true });
    fireEvent.pointerUp(el);
    Object.defineProperty(el, "scrollHeight", { value: 90, configurable: true });
    fireEvent.input(el, { target: { value: "short" } });
    expect(el.style.height).toBe("220px");
  });
});
