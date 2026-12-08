import { describe, expect, it } from "bun:test";
import { Incidents } from "../incidents";

const HOLD = 120_000;
const REMIND = 1_800_000;
const redis = { subject: "Redis", detail: "not answering" };

describe("incidents", () => {
  it("tell a problem once it has been seen for the hold, and again when it is gone", () => {
    const incidents = new Incidents({ holdMs: HOLD, remindEveryMs: REMIND });
    expect(incidents.update([redis], 0)).toEqual([]);
    expect(incidents.update([redis], HOLD - 1)).toEqual([]);
    expect(incidents.update([redis], HOLD)).toEqual(["ALERT Redis: not answering"]);
    expect(incidents.update([redis], HOLD + 15_000)).toEqual([]);
    expect(incidents.update([], HOLD + 30_000)).toEqual(["OK Redis, after 2m 30s"]);
    expect(incidents.update([], HOLD + 45_000)).toEqual([]);
  });

  it("never tell a problem shorter than the hold", () => {
    const incidents = new Incidents({ holdMs: HOLD, remindEveryMs: REMIND });
    expect(incidents.update([redis], 0)).toEqual([]);
    expect(incidents.update([], 60_000)).toEqual([]);
    // seen again: the hold starts over
    expect(incidents.update([redis], 90_000)).toEqual([]);
    expect(incidents.update([redis], 90_000 + HOLD - 1)).toEqual([]);
  });

  it("tell at once a problem the data dates back past the hold", () => {
    const incidents = new Incidents({ holdMs: HOLD, remindEveryMs: REMIND });
    expect(incidents.update([{ subject: "v2", detail: "nothing published for 3m 00s", since: 0 }], 180_000))
      .toEqual(["ALERT v2: nothing published for 3m 00s"]);
  });

  it("remind of told problems every interval, with their latest detail", () => {
    const incidents = new Incidents({ holdMs: HOLD, remindEveryMs: REMIND });
    expect(incidents.reminder(0)).toEqual([]);
    incidents.update([{ subject: "v2", detail: "nothing published for 2m 00s", since: 0 }], HOLD);
    incidents.update([{ subject: "v2", detail: "nothing published for 30m 00s", since: 0 }], HOLD + REMIND - 1);
    expect(incidents.reminder(HOLD + REMIND - 1)).toEqual([]);
    expect(incidents.reminder(HOLD + REMIND)).toEqual(["STILL v2: nothing published for 30m 00s"]);
    expect(incidents.reminder(HOLD + REMIND + 1)).toEqual([]);
    expect(incidents.told()).toEqual(["v2: nothing published for 30m 00s"]);
  });
});
