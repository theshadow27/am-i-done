import { describe, expect, it } from "bun:test";

import * as api from "./index.js";

describe("the public API", () => {
  it("exports what stage and rule files use at run time", () => {
    expect(Object.keys(api).sort()).toEqual(["BIOME_LEFTOVERS", "REACT_ACT", "spawnCaptured", "testRule", "walk"]);
  });
});
