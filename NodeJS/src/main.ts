import { run } from './app.ts';
import { error, Fatal } from './output.ts';
import { PROJECT_URL } from './project.ts';

async function main(): Promise<number> {
  if (process.platform !== 'linux') {
    process.stderr.write('UbuntuProot runs on Linux only (for example a Pterodactyl Node.js server).\n');
    return 1;
  }
  try {
    return await run();
  } catch (failure) {
    const systemError = /^E[A-Z]+$/.test((failure as NodeJS.ErrnoException).code ?? '');
    if (failure instanceof Fatal || systemError) error(`Error: ${(failure as Error).message}`);
    else error(`Unexpected error. Please report it at ${PROJECT_URL}/issues\n${(failure as Error).stack}`);
    return 1;
  }
}

void main().then((code) => process.exit(code));
