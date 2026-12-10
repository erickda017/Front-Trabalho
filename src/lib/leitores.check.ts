import assert from "node:assert/strict";
import { leitoresSugeridos } from "./leitores.ts";
assert.equal(leitoresSugeridos(2, 8), 1);
assert.equal(leitoresSugeridos(4, 8), 2);
assert.equal(leitoresSugeridos(8, 16), 4);
assert.equal(leitoresSugeridos(32, 16), 6, "teto de 6");
assert.equal(leitoresSugeridos(16, 4), 2, "pouca memória limita");
assert.equal(leitoresSugeridos(8, undefined), 4);
console.log("leitores: ok");
