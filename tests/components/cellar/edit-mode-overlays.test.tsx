import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

vi.mock("@/hooks/use-checkout", () => ({
  useCheckout: () => ({ startCheckout: vi.fn(), checkoutLoading: false }),
}));

import { FloatingModeIndicator } from "@/components/cellar/floating-mode-indicator";
import { RowConfigPopover } from "@/components/cellar/row-config-popover";
import { CellarChat } from "@/components/chat/cellar-chat";
import { setChatFabSuppressed, setChatPanelOpen } from "@/components/chat/chat-open-store";

describe("Cellar Edit Mode overlay layering", () => {
  beforeEach(() => {
    setChatFabSuppressed(false);
    setChatPanelOpen(false);
    sessionStorage.clear();
  });

  afterEach(() => {
    setChatFabSuppressed(false);
    setChatPanelOpen(false);
  });

  it("renders FloatingModeIndicator below z-50 overlays and hides it when hidden=true", () => {
    const baseProps = {
      moveMode: false,
      editMode: true,
      saving: false,
      onExitMoveMode: vi.fn(),
      onSaveEditMode: vi.fn(),
      onShowDiscardConfirm: vi.fn(),
    };

    const { rerender, container } = render(<FloatingModeIndicator {...baseProps} />);
    const indicator = screen.getByText("Edit Mode").closest("div");
    expect(indicator).not.toBeNull();
    expect(indicator!.className).toContain("z-40");
    expect(indicator!.className).not.toContain("z-50");

    rerender(<FloatingModeIndicator {...baseProps} hidden />);
    expect(container.firstChild).toBeNull();
  });

  it("portals RowConfigPopover to document.body at z-50, clears mobile bottom nav, and closes on Escape", () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });

    const onClose = vi.fn();
    const anchorRect = {
      top: 500,
      bottom: 540,
      left: 16,
      right: 374,
      width: 358,
      height: 40,
      x: 16,
      y: 500,
      toJSON: () => ({}),
    } as DOMRect;

    const { container } = render(
      <div data-testid="inline-parent">
        <RowConfigPopover
          rowIndex={0}
          shelfNumber={1}
          currentType="slots"
          cols={11}
          depth={1}
          rowConfig={{ row: 0, interleaved: true, leftOrientation: "base" }}
          onChangeType={vi.fn()}
          onUpdateStorageRow={vi.fn()}
          onUpdateRowConfig={vi.fn()}
          onClose={onClose}
          anchorRect={anchorRect}
        />
      </div>
    );

    const dialog = screen.getByRole("dialog", { name: "Shelf 1 settings" });
    expect(dialog.className).toContain("z-50");
    expect(dialog.parentElement).toBe(document.body);
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Initial computePosition (default 360px height) must clamp above the 72px mobile bottom nav clearance:
    // maxTop = 844 - 360 - 72 = 412, whereas anchorRect.bottom + 6 = 546
    expect(parseFloat(dialog.style.top)).toBeLessThanOrEqual(412);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
  });

  it("keeps closed CellarChat FAB at z-40 and hides it while suppressed (e.g. during Cellar Edit Mode)", () => {
    render(<CellarChat wines={[]} hasAI />);

    const openBtn = screen.getByRole("button", { name: /open chat/i });
    const wrapper = openBtn.parentElement!;
    expect(wrapper.className).toContain("z-40");
    expect(wrapper.className).not.toContain("z-50");

    // Suppressing hides the closed FAB
    act(() => {
      setChatFabSuppressed(true);
    });
    expect(screen.queryByRole("button", { name: /open chat/i })).toBeNull();

    // Clearing restores it
    act(() => {
      setChatFabSuppressed(false);
    });
    const restoredBtn = screen.getByRole("button", { name: /open chat/i });
    expect(restoredBtn).toBeInTheDocument();

    // Opening chat promotes the FAB wrapper to z-50 and stays visible even if suppressed
    fireEvent.pointerUp(restoredBtn);
    const [fabCloseBtn] = screen.getAllByRole("button", { name: /close chat/i });
    expect(fabCloseBtn.parentElement!.className).toContain("z-50");

    act(() => {
      setChatFabSuppressed(true);
    });
    expect(screen.getAllByRole("button", { name: /close chat/i }).length).toBeGreaterThanOrEqual(1);
  });
});
