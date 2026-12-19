// Entry so that `node --test bayt/test/` (Node 22 treats a directory argument as a module path) runs every suite.
import './api.test.mjs';
import './time.test.mjs';
import './push.test.mjs';
import './parse.test.mjs';
import './review.test.mjs';
