import { afterEach } from "vitest";

import { resetGateObservation } from "./gate-observation";

afterEach(() => {
  resetGateObservation();
});
