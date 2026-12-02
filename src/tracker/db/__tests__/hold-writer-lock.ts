import { WriterLock } from "../writer-lock";

/** Another process for the writer lock's tests: takes the lock on the database it is given and holds it until killed. */
const lock = new WriterLock(process.argv[2]!);
console.log("held");
// the timer keeps the process, and with it the lock, alive
setInterval(() => lock, 60_000);
