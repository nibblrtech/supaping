'use strict';

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const cron = require('node-cron');

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------
function ts() {
  return new Date().toISOString();
}

function log(level, ...args) {
  console.log(`[${ts()}] [${level.toUpperCase()}]`, ...args);
}

const logger = {
  info:  (...a) => log('INFO',  ...a),
  warn:  (...a) => log('WARN',  ...a),
  error: (...a) => log('ERROR', ...a),
  debug: (...a) => log('DEBUG', ...a),
};

// ---------------------------------------------------------------------------
// Configuration — sourced entirely from .env
// ---------------------------------------------------------------------------
const CRON_SCHEDULE = process.env.CRON_SCHEDULE || '0 0 * * *';
const CRON_TIMEZONE = process.env.CRON_TIMEZONE || 'UTC';

/**
 * Reads all SUPABASE_PROJECT_N_* entries from process.env and returns an
 * array of project descriptors, e.g.:
 *   [ { name, url, key }, { name, url, key }, … ]
 *
 * Projects are discovered by scanning for SUPABASE_PROJECT_1_URL,
 * SUPABASE_PROJECT_2_URL, … until a gap is found.
 */
function loadProjects() {
  const projects = [];
  let n = 1;

  while (true) {
    const url  = process.env[`SUPABASE_PROJECT_${n}_URL`];
    const key  = process.env[`SUPABASE_PROJECT_${n}_KEY`];
    const name = process.env[`SUPABASE_PROJECT_${n}_NAME`] || `Project ${n}`;

    if (!url && !key) break; // no more projects defined

    const missing = [];
    if (!url) missing.push(`SUPABASE_PROJECT_${n}_URL`);
    if (!key) missing.push(`SUPABASE_PROJECT_${n}_KEY`);

    if (missing.length > 0) {
      logger.error(`Project ${n} ("${name}") is incomplete. Missing: ${missing.join(', ')}`);
      logger.error('Please fill in the values in your .env file and restart.');
      process.exit(1);
    }

    projects.push({ name, url, key });
    n++;
  }

  return projects;
}

function validateConfig(projects) {
  if (projects.length === 0) {
    logger.error('No Supabase projects found in .env.');
    logger.error('Add at least one project using SUPABASE_PROJECT_1_URL / _KEY / _NAME.');
    process.exit(1);
  }

  logger.info(`Found ${projects.length} Supabase project(s):`);
  projects.forEach((p, i) => {
    logger.info(`  [${i + 1}] ${p.name} — ${p.url}`);
  });
  logger.info(`CRON_SCHEDULE : ${CRON_SCHEDULE}`);
  logger.info(`CRON_TIMEZONE : ${CRON_TIMEZONE}`);
}

// ---------------------------------------------------------------------------
// Build one Supabase client per project
// ---------------------------------------------------------------------------
function buildClients(projects) {
  return projects.map((p) => {
    logger.info(`Initialising Supabase client for "${p.name}" (${p.url})...`);
    const client = createClient(p.url, p.key, {
      auth: { persistSession: false },
    });
    logger.info(`  Client ready for "${p.name}".`);
    return { ...p, client };
  });
}

// ---------------------------------------------------------------------------
// Per-project query config map.
// Key   : must exactly match the _NAME value in .env (case-sensitive).
// Value : array of query entries — each has a human-readable `name` and a
//         `run` factory that receives the Supabase client and returns the
//         query promise.
//
// To add queries for a project, append entries to its array.
// To add a new project, add a new key that matches its _NAME in .env.
// Projects not listed here fall back to DEFAULT_QUERIES.
// ---------------------------------------------------------------------------
const PROJECT_QUERIES = {
  'RealFit-AI': [
    {
      name: 'profiles — count rows (Profile)',
      run: (client) => client.from('Profile').select('*', { count: 'exact', head: true }),
    },
    // ---- add more RealFit-AI queries here ----
  ],
  'MenuPicAI': [
    {
      name: 'profiles — count rows (profile)',
      run: (client) => client.from('profile').select('*', { count: 'exact', head: true }),
    },
    // ---- add more MenuPicAI queries here ----
  ],
};

// Fallback used when a project name has no entry in PROJECT_QUERIES above.
const DEFAULT_QUERIES = [
  {
    name: 'profiles — count rows (profile)',
    run: (client) => client.from('profile').select('*', { count: 'exact', head: true }),
  },
];

function buildQueryPipeline(projectName, client) {
  const queries = PROJECT_QUERIES[projectName] || DEFAULT_QUERIES;

  if (!PROJECT_QUERIES[projectName]) {
    logger.warn(`No query config found for project "${projectName}" — using DEFAULT_QUERIES.`);
  }

  // Bind the client into each entry so callers just call step.run()
  return queries.map((q) => ({
    name: q.name,
    run: () => q.run(client),
  }));
}

// ---------------------------------------------------------------------------
// Execute every query in the pipeline for a single project
// ---------------------------------------------------------------------------
async function runQueryPipelineForProject(project) {
  const { name, client } = project;
  const pipeline = buildQueryPipeline(name, client);

  logger.info(`  ── Project "${name}" — ${pipeline.length} query/queries to run ──`);

  let successCount = 0;
  let failureCount = 0;

  for (let i = 0; i < pipeline.length; i++) {
    const step      = pipeline[i];
    const stepLabel = `    [query ${i + 1}/${pipeline.length}] "${step.name}"`;

    logger.info(`${stepLabel} — starting...`);
    const stepStart = Date.now();

    try {
      const { data, count, error, status, statusText } = await step.run();
      const elapsed = Date.now() - stepStart;

      if (error) {
        failureCount++;
        logger.error(`${stepLabel} — ERROR after ${elapsed}ms.`);
        logger.error(`    HTTP status : ${status} ${statusText || ''}`);
        logger.error(`    Error code  : ${error.code || 'n/a'}`);
        logger.error(`    Message     : ${error.message}`);
        logger.error(`    Details     : ${error.details || 'none'}`);
        logger.error(`    Hint        : ${error.hint    || 'none'}`);
      } else {
        successCount++;
        const rowCount = count !== null && count !== undefined ? count : (Array.isArray(data) ? data.length : 'n/a');
        logger.info(`${stepLabel} — SUCCESS in ${elapsed}ms. Row count: ${rowCount}`);
        if (rowCount === 0) {
          logger.warn(`    Count is 0 — table may be empty or RLS is filtering all rows.`);
        }
      }
    } catch (err) {
      failureCount++;
      const elapsed = Date.now() - stepStart;
      logger.error(`${stepLabel} — UNEXPECTED EXCEPTION after ${elapsed}ms: ${err.message}`);
      logger.error(`    Stack: ${err.stack}`);
    }
  }

  logger.info(`  ── Project "${name}" done. Succeeded: ${successCount}, Failed: ${failureCount} ──`);
  return { successCount, failureCount };
}

// ---------------------------------------------------------------------------
// Iterate over every project and run its query pipeline
// ---------------------------------------------------------------------------
async function runAllProjects(projects) {
  const runAt = new Date();

  logger.info('============================================================');
  logger.info(`SCHEDULED RUN STARTING — ${runAt.toISOString()}`);
  logger.info(`Projects to process: ${projects.length}`);
  logger.info('============================================================');

  let totalSuccess = 0;
  let totalFailure = 0;

  for (let p = 0; p < projects.length; p++) {
    const project     = projects[p];
    const projectLabel = `[project ${p + 1}/${projects.length}] "${project.name}"`;

    logger.info(`${projectLabel} — starting...`);
    const projectStart = Date.now();

    const { successCount, failureCount } = await runQueryPipelineForProject(project);
    const projectElapsed = Date.now() - projectStart;

    totalSuccess += successCount;
    totalFailure += failureCount;

    logger.info(`${projectLabel} — finished in ${projectElapsed}ms.`);
  }

  const totalElapsed = Date.now() - runAt.getTime();
  logger.info('============================================================');
  logger.info(`SCHEDULED RUN COMPLETE — ${new Date().toISOString()}`);
  logger.info(`  Projects processed  : ${projects.length}`);
  logger.info(`  Queries succeeded   : ${totalSuccess}`);
  logger.info(`  Queries failed      : ${totalFailure}`);
  logger.info(`  Total wall time     : ${totalElapsed}ms`);
  logger.info('============================================================');
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
function main() {
  logger.info('========================================');
  logger.info(' supaping — Supabase keep-alive service ');
  logger.info(`  Process ID (PID) : ${process.pid}`);
  logger.info(`  Node.js version  : ${process.version}`);
  logger.info(`  Started at       : ${ts()}`);
  logger.info('========================================');

  const projects = loadProjects();
  validateConfig(projects);
  const hydratedProjects = buildClients(projects);

  // -------------------------------------------------------------------------
  // One-shot mode: RUN_ONCE=true — run the pipeline immediately then exit.
  // Used by: npm run ping
  // -------------------------------------------------------------------------
  if (process.env.RUN_ONCE === 'true') {
    logger.info('RUN_ONCE mode — executing pipeline once then exiting.');
    runAllProjects(hydratedProjects)
      .then(() => {
        logger.info('RUN_ONCE complete. Exiting.');
        process.exit(0);
      })
      .catch((err) => {
        logger.error('RUN_ONCE pipeline error:', err.message);
        logger.error(err.stack);
        process.exit(1);
      });
    return;
  }

  // -------------------------------------------------------------------------
  // Scheduled (long-running) mode — default
  // -------------------------------------------------------------------------

  // Validate the cron expression before scheduling
  if (!cron.validate(CRON_SCHEDULE)) {
    logger.error(`Invalid CRON_SCHEDULE value: "${CRON_SCHEDULE}"`);
    logger.error('Please provide a valid 5-field cron expression (e.g. "0 0 * * *").');
    process.exit(1);
  }

  logger.info(`Scheduling runs with cron "${CRON_SCHEDULE}" (timezone: ${CRON_TIMEZONE}).`);
  logger.info('Process will stay alive. The next run will happen according to the schedule above.');

  cron.schedule(CRON_SCHEDULE, () => {
    runAllProjects(hydratedProjects).catch((err) => {
      logger.error('Unhandled error inside runAllProjects:', err.message);
      logger.error(err.stack);
    });
  }, { timezone: CRON_TIMEZONE });

  // Graceful shutdown
  process.on('SIGTERM', () => {
    logger.info('Received SIGTERM — shutting down gracefully.');
    process.exit(0);
  });
  process.on('SIGINT', () => {
    logger.info('Received SIGINT (Ctrl+C) — shutting down gracefully.');
    process.exit(0);
  });

  logger.info('Service is running. Waiting for the next scheduled trigger...');
}

main();
