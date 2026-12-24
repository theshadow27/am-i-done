/** What `bun test --preload` loads for a unit class with `io_fence = true`: see io-fence.ts. */
import { mock } from "bun:test";

import { raiseIoFence, TARGETS } from "./io-fence.js";

raiseIoFence(TARGETS, (name, factory) => mock.module(name, factory));
