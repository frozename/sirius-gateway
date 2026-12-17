// Tier-raise rehearsal driver. Run from the repository root:
//   bun run rehearse:tier-raise [--ledger <admin-backup-archive> [--receipt <file>]] [--keep]
// It never writes to the supplied archive or to the configured live ledger;
// see docs/tier-raise.md for the procedure it rehearses.
import { main } from '../../../../../../apps/sirius-api/src/included/tier-raise-rehearsal';

process.exitCode = main(process.argv.slice(2));
