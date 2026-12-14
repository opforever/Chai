import 'dotenv/config';
import { registerSlashCommands } from '../src/server/discordRest.js';

async function main() {
  const applicationId = process.env.DISCORD_APPLICATION_ID;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;

  if (!applicationId || !botToken) {
    console.error(
      'Missing DISCORD_APPLICATION_ID or DISCORD_BOT_TOKEN in environment variables.'
    );
    process.exit(1);
  }

  const res = await registerSlashCommands({ applicationId, botToken, guildId });
  console.log(
    `Registered ${res.count} slash command group(s) (${res.scope} scope).`
  );
}

main().catch((err) => {
  console.error('Failed to register commands:', err);
  process.exit(1);
});
