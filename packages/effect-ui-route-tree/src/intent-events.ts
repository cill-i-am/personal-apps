type IntentTarget = Pick<HTMLAnchorElement, "addEventListener" | "removeEventListener"> & {
  readonly matches?: (selector: string) => boolean;
  readonly ownerDocument?: Pick<Document, "hasFocus">;
};

export type IntentSignal = "wait" | "now" | "stop";

/** Track overlapping hover and keyboard cues, including focus present before hydration. */
export const attachIntentEvents = (
  link: IntentTarget,
  warmOnTouchStart: boolean,
  emit: (signal: IntentSignal) => void,
) => {
  let hovering = false;
  let focused = false;
  let active = false;
  const update = () => {
    const next = hovering || focused;
    if (active !== next) {
      active = next;
      emit(next ? "wait" : "stop");
    }
  };
  const enter = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      return;
    }
    hovering = true;
    update();
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      return;
    }
    hovering = false;
    update();
  };
  const focus = () => {
    focused = true;
    update();
  };
  const blur = () => {
    focused = false;
    update();
  };
  const touch = (event: PointerEvent) => {
    if (event.pointerType === "touch" && event.isPrimary) {
      emit("now");
    }
  };
  link.addEventListener("pointerenter", enter);
  link.addEventListener("pointerleave", leave);
  link.addEventListener("focus", focus);
  link.addEventListener("blur", blur);
  if (warmOnTouchStart) {
    link.addEventListener("pointerdown", touch);
  }
  if (link.matches?.(":focus-visible") === true && link.ownerDocument?.hasFocus() === true) {
    focus();
  }
  return () => {
    link.removeEventListener("pointerenter", enter);
    link.removeEventListener("pointerleave", leave);
    link.removeEventListener("focus", focus);
    link.removeEventListener("blur", blur);
    if (warmOnTouchStart) {
      link.removeEventListener("pointerdown", touch);
    }
  };
};
