import { main } from "./pcparts/cli";

const args = process.argv.slice(2);
const effective = args.length === 0 ? ["daemon"] : args;

main(effective)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
