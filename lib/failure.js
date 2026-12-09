"use strict";
const { SSMClient, GetParametersCommand } = require("@aws-sdk/client-ssm");
const fetch = require("node-fetch");
const childProcess = require("child_process");
const Mitm = require("mitm");

const ssm = new SSMClient();

let mitm = null;

function clearMitm() {
  if (mitm != null) {
    mitm.disable();
  }
}

const DEFAULTS = Object.freeze({
  isEnabled: false,
});
// How long a failed request may keep the last config, so that stopping an experiment still takes
// effect while SSM or AppConfig keep failing.
const MAX_STALE_MS = 10000;

let lastConfig = null;
let lastFetchedAt = 0;
let lastSucceededAt = 0;

function ssmCacheTtl() {
  const raw = process.env.FAILURE_INJECTION_CACHE_TTL_MS;
  const ttl = raw != null && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(ttl) && ttl >= 0 ? ttl : 1000;
}

async function fetchAppConfig() {
  let appconfigPort = 2772;
  if (process.env.AWS_APPCONFIG_EXTENSION_HTTP_PORT) {
    appconfigPort = process.env.AWS_APPCONFIG_EXTENSION_HTTP_PORT;
  }
  const url =
    "http://localhost:" +
    appconfigPort +
    "/applications/" +
    process.env.FAILURE_APPCONFIG_APPLICATION +
    "/environments/" +
    process.env.FAILURE_APPCONFIG_ENVIRONMENT +
    "/configurations/" +
    process.env.FAILURE_APPCONFIG_CONFIGURATION;
  const response = await fetch(url);
  // A missing configuration disables injection like a missing SSM parameter; server errors and
  // throttling are failed requests.
  if (response.status >= 500 || response.status === 429) {
    const body = await response.text().catch(() => "");
    throw new Error(
      "AppConfig responded with " + response.status + ": " + body.slice(0, 200),
    );
  }
  if (!response.ok) {
    return null;
  }
  return await response.text();
}

async function fetchSsmConfig() {
  const params = {
    Names: [process.env.FAILURE_INJECTION_PARAM],
  };
  const response = await ssm.send(new GetParametersCommand(params));
  if (
    response.InvalidParameters != null &&
    response.InvalidParameters.length > 0
  ) {
    return null;
  }
  return response.Parameters[0].Value;
}

function parseConfig(raw) {
  if (raw == null) {
    return DEFAULTS;
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    console.error(err);
    return DEFAULTS;
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    console.error(
      "Ignoring failure injection config that isn't an object: " + raw,
    );
    return DEFAULTS;
  }
  return config;
}

async function getConfig() {
  const appConfig = !!process.env.FAILURE_APPCONFIG_CONFIGURATION;
  if (!appConfig && !process.env.FAILURE_INJECTION_PARAM) {
    return DEFAULTS;
  }
  const now = Date.now();
  // The AppConfig Lambda extension caches on its own; SSM would be called on every invocation.
  if (!appConfig && lastConfig != null && now - lastFetchedAt < ssmCacheTtl()) {
    return lastConfig;
  }
  lastFetchedAt = now;
  let raw;
  try {
    raw = appConfig ? await fetchAppConfig() : await fetchSsmConfig();
  } catch (err) {
    // A throttled request keeps the running experiment for a while instead of disabling it right away.
    console.error(err);
    if (lastConfig == null || now - lastSucceededAt > MAX_STALE_MS) {
      lastConfig = DEFAULTS;
    }
    return lastConfig;
  }
  lastSucceededAt = now;
  lastConfig = parseConfig(raw);
  return lastConfig;
}

const injectFailure = function (fn) {
  const run = async function (thisArg, args, handler) {
    // A block left by the previous invocation would intercept the config request.
    clearMitm();
    const config = await getConfig();
    return injectFailureInternal(handler, config).apply(thisArg, args);
  };

  // No declared parameters: Lambda treats a handler declaring a third one as callback-style, which
  // Node.js 24 rejects and Node.js 22 warns about.
  return function () {
    const context = arguments[1];
    const callback = arguments[2];
    if (typeof callback !== "function") {
      return run(this, arguments, fn);
    }

    // Lambda uses a returned promise and ignores the callback, so an async wrapper loses the result of
    // callback handlers. With a callback, the wrapper returns nothing and answers through the callback
    // the way the runtime would for the handler itself: callback handlers answer on their own, and
    // promises are forwarded.
    let called = false;
    let returnedPromise = false;
    const handler = function () {
      called = true;
      const result = fn.apply(this, arguments);
      returnedPromise = result != null && typeof result.then === "function";
      return result;
    };
    run(this, arguments, handler).then(
      (result) => {
        // An injected status code or a promise answers right away, as Lambda does for async handlers.
        if (!called || returnedPromise) {
          if (context != null) {
            context.callbackWaitsForEmptyEventLoop = false;
          }
          callback(null, result);
        }
      },
      // The callback reports an empty error as success.
      (err) =>
        callback(err != null ? err : new Error("Handler rejected with " + err)),
    );
  };
};

const injectFailureInternal = function (fn, config) {
  return async function () {
    try {
      clearMitm();

      if (config.isEnabled === true && Math.random() < config.rate) {
        if (config.failureMode === "latency") {
          const latencyRange = config.maxLatency - config.minLatency;
          const setLatency = Math.floor(
            config.minLatency + Math.random() * latencyRange,
          );
          console.log("Injecting " + setLatency + " ms latency.");
          await new Promise((resolve) => setTimeout(resolve, setLatency));
        } else if (config.failureMode === "exception") {
          console.log("Injecting exception message: " + config.exceptionMsg);
          throw new Error(config.exceptionMsg);
        } else if (config.failureMode === "statuscode") {
          console.log("Injecting status code: " + config.statusCode);
          return { statusCode: config.statusCode };
        } else if (config.failureMode === "diskspace") {
          console.log("Injecting disk space: " + config.diskSpace + " MB");
          childProcess.spawnSync("dd", [
            "if=/dev/zero",
            "of=/tmp/diskspace-failure-" + Date.now() + ".tmp",
            "count=1000",
            "bs=" + config.diskSpace * 1000,
          ]);
        } else if (config.failureMode === "denylist") {
          console.log(
            "Injecting dependency failure through a network block for denylisted sites: " +
              config.denylist,
          );

          try {
            // attach a handler to filter the configured deny patterns
            const blRegexs = [];
            config.denylist.forEach(function (regexStr) {
              blRegexs.push(new RegExp(regexStr));
            });

            if (blRegexs.length !== 0) {
              // if the global mitm doesn't yet exist, create it now
              if (mitm == null) {
                mitm = Mitm();
              }
              mitm.enable();
              mitm.on("connect", function (socket, opts) {
                let block = false;
                blRegexs.forEach(function (blRegex) {
                  if (blRegex.test(opts.host)) {
                    console.log(
                      "Intercepted network connection to " + opts.host,
                    );
                    block = true;
                  }
                });
                if (block) {
                  socket.end();
                } else {
                  socket.bypass();
                }
              });

              // remove any previously attached handlers, leaving only the most recently added
              while (typeof mitm._events.connect !== "function") {
                mitm.removeListener("connect", mitm._events.connect[0]);
              }
            }
          } catch (ex) {
            console.log("Error while handling network block failure.", ex);
            clearMitm();
          }
        }
      }
      return fn.apply(this, arguments);
    } catch (ex) {
      console.log(ex);
      throw ex;
    }
  };
};

module.exports = injectFailure;
if (process.env.NODE_ENV === "test") {
  module.exports.injectFailureInternal = injectFailureInternal;
  module.exports.resetConfigCache = function () {
    lastConfig = null;
    lastFetchedAt = 0;
    lastSucceededAt = 0;
  };
}
