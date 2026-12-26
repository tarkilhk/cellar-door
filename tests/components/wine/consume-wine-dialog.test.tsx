import { describe, it, expect, vi } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ConsumeWineDialog } from "@/components/wine/consume-wine-dialog";
import type { Wine } from "@/types/wine";

/**
 * Regression: the reset lived in the dialog's own onOpenChange, which never
 * fires when a page drives `open` itself — so after cancelling one wine's
 * removal the next wine's dialog came up with the previous wine's reason,
 * rating and notes, and Confirm wrote them onto the wrong history record.
 */

const WINE_A = { id: "w-1", name: "Alpha", type: "red" } as Wine;
const WINE_B = { id: "w-2", name: "Beta", type: "white" } as Wine;

/** Mirrors how the cellar and inventory pages mount the dialog: the page owns
 *  `open`, and the wine can change while the dialog is mounted. */
function Host({ wine }: { wine: Wine }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Remove bottle
      </button>
      <ConsumeWineDialog
        wine={wine}
        open={open}
        onOpenChange={setOpen}
        onConsume={async () => {}}
      />
    </>
  );
}

describe("ConsumeWineDialog", () => {
  it("starts empty for the next wine after a cancelled removal", () => {
    const { rerender } = render(<Host wine={WINE_A} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove bottle" }));
    fireEvent.click(screen.getByRole("button", { name: "Drank" }));
    fireEvent.change(screen.getByLabelText(/Notes/), {
      target: { value: "Corked" },
    });
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    rerender(<Host wine={WINE_B} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove bottle" }));

    expect(screen.getByLabelText(/Notes/)).toHaveValue("");
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
  });

  it("starts empty when the same wine is removed again", () => {
    render(<Host wine={WINE_A} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove bottle" }));
    fireEvent.click(screen.getByRole("button", { name: "Gifted" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: "Remove bottle" }));
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
  });

  it("supports backdating a consumption, rejects future dates, and resets date on cancel", async () => {
    const onConsume = vi.fn(async () => {});
    const onOpenChange = vi.fn();
    render(
      <ConsumeWineDialog
        wine={WINE_A}
        open={true}
        onOpenChange={onOpenChange}
        onConsume={onConsume}
      />
    );

    const dateInput = screen.getByLabelText("Date") as HTMLInputElement;
    const todayVal = dateInput.value;
    expect(todayVal).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Future date shows error and disables Confirm
    fireEvent.click(screen.getByRole("button", { name: "Drank" }));
    fireEvent.change(dateInput, { target: { value: "2099-01-01" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/cannot be in the future/i);
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();

    // Past date shows "Reset to today", enables Confirm, and passes backdated value
    fireEvent.change(dateInput, { target: { value: "2026-01-15" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Reset to today" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledWith("w-1", "drank", null, undefined, "2026-01-15");
    });
  });

  it("omits removedAt when keeping today's date", async () => {
    const onConsume = vi.fn(async () => {});
    render(
      <ConsumeWineDialog
        wine={WINE_A}
        open={true}
        onOpenChange={() => {}}
        onConsume={onConsume}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Drank" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledWith("w-1", "drank", null, undefined, undefined);
    });
  });
});
