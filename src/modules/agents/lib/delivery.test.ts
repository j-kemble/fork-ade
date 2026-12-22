// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it } from "vitest";
import { resolveAgentNotificationDelivery } from "./delivery";

describe("resolveAgentNotificationDelivery", () => {
  it("stays silent while the user is looking at the agent", () => {
    expect(
      resolveAgentNotificationDelivery({
        focused: true,
        visible: true,
        allowToast: true,
      }),
    ).toBe("none");
  });

  it("uses a native alert while One Terminal is unfocused", () => {
    expect(
      resolveAgentNotificationDelivery({
        focused: false,
        visible: false,
        allowToast: true,
      }),
    ).toBe("native");
  });

  it("uses an in-app toast for a hidden agent", () => {
    expect(
      resolveAgentNotificationDelivery({
        focused: true,
        visible: false,
        allowToast: true,
      }),
    ).toBe("toast");
  });

  it("keeps quiet updates in the notification bell", () => {
    expect(
      resolveAgentNotificationDelivery({
        focused: true,
        visible: false,
        allowToast: false,
      }),
    ).toBe("bell");
  });
});
