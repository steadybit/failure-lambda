"use strict";

const injectFailure = require("./failure");
const injectFailureInternal = injectFailure.injectFailureInternal;
const http = require("http");
const https = require("https");
const net = require("net");
const { SSMClient } = require("@aws-sdk/client-ssm");

const remoteCallingLambda = async (event, context) => {
  const fetch = require("node-fetch");
  const response = await fetch(
    "https://raw.githubusercontent.com/steadybit/failure-lambda/main/package.json",
    { agent: new https.Agent({ keepAlive: false }) }, // keepAlive is enabled by default in node >= 19
  );
  const json = await response.json();
  return {
    statusCode: 200,
    body: json.name,
  };
};

const ssmResponse = (config) => ({
  Parameters: [{ Value: JSON.stringify(config) }],
});

describe("failure", () => {
  afterEach(() => {
    injectFailure.resetConfigCache();
  });

  describe("config", () => {
    const statusCodeConfig = {
      isEnabled: true,
      failureMode: "statuscode",
      rate: 1,
      statusCode: 404,
    };
    const handler = async () => ({ statusCode: 200 });
    let now;
    let send;

    beforeEach(() => {
      process.env.FAILURE_INJECTION_PARAM = "failureLambdaConfig";
      now = 1000000;
      jest.spyOn(Date, "now").mockImplementation(() => now);
      send = jest.spyOn(SSMClient.prototype, "send");
      jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      delete process.env.FAILURE_INJECTION_PARAM;
      delete process.env.FAILURE_INJECTION_CACHE_TTL_MS;
      jest.restoreAllMocks();
    });

    it("should reuse the SSM parameter for a second", async () => {
      send.mockResolvedValue(ssmResponse(statusCodeConfig));
      const wrapped = injectFailure(handler);

      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      now += 999;
      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      expect(send).toHaveBeenCalledTimes(1);

      send.mockResolvedValue(ssmResponse({ isEnabled: false }));
      now += 1;
      expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("should fetch the SSM parameter every time with a TTL of 0", async () => {
      process.env.FAILURE_INJECTION_CACHE_TTL_MS = "0";
      send.mockResolvedValue(ssmResponse(statusCodeConfig));
      const wrapped = injectFailure(handler);

      await wrapped({}, {});
      await wrapped({}, {});
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("should keep the last config when fetching fails", async () => {
      send.mockResolvedValueOnce(ssmResponse(statusCodeConfig));
      send.mockRejectedValueOnce(new Error("ThrottlingException"));
      const wrapped = injectFailure(handler);

      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      now += 1000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("should use the default TTL when the variable is empty", async () => {
      process.env.FAILURE_INJECTION_CACHE_TTL_MS = " ";
      send.mockResolvedValue(ssmResponse(statusCodeConfig));
      const wrapped = injectFailure(handler);

      await wrapped({}, {});
      now += 999;
      await wrapped({}, {});
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("should wait a TTL before retrying a failed fetch", async () => {
      send.mockResolvedValueOnce(ssmResponse(statusCodeConfig));
      send.mockRejectedValueOnce(new Error("ThrottlingException"));
      const wrapped = injectFailure(handler);

      await wrapped({}, {});
      now += 1000;
      await wrapped({}, {});
      now += 999;
      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("should disable injection when fetching fails for more than 10 seconds", async () => {
      send.mockResolvedValueOnce(ssmResponse(statusCodeConfig));
      send.mockRejectedValue(new Error("ThrottlingException"));
      const wrapped = injectFailure(handler);

      await wrapped({}, {});
      now += 10000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      now += 1000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
    });

    it("should disable injection when the parameter isn't valid JSON", async () => {
      send.mockResolvedValueOnce(ssmResponse(statusCodeConfig));
      send.mockResolvedValueOnce({
        Parameters: [{ Value: "{isEnabled: false}" }],
      });
      const wrapped = injectFailure(handler);

      await wrapped({}, {});
      now += 1000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
    });

    it.each(["null", "42", '"enabled"', "[]"])(
      "should disable injection when the parameter is %s",
      async (value) => {
        send.mockResolvedValueOnce(ssmResponse(statusCodeConfig));
        send.mockResolvedValueOnce({ Parameters: [{ Value: value }] });
        const wrapped = injectFailure(handler);

        expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
        now += 1000;
        expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("isn't an object"),
        );
      },
    );

    it("should disable injection when the first fetch fails", async () => {
      send.mockRejectedValueOnce(new Error("ThrottlingException"));

      expect(await injectFailure(handler)({}, {})).toEqual({ statusCode: 200 });
    });
  });

  describe("runtime callback", () => {
    const invoke = (handler, event = {}, context = {}) =>
      new Promise((resolve) => {
        const returned = injectFailure(handler)(event, context, (err, res) =>
          resolve({ err, res, returned, context }),
        );
      });

    afterEach(() => {
      delete process.env.FAILURE_INJECTION_PARAM;
      jest.restoreAllMocks();
    });

    it("should leave the answer to a callback handler", async () => {
      const handler = (event, context, callback) => {
        setImmediate(() => callback(null, { statusCode: 200, body: event }));
      };

      const { err, res, returned, context } = await invoke(handler, "hello");
      expect(err).toBeNull();
      expect(res).toEqual({ statusCode: 200, body: "hello" });
      expect(returned).toBeUndefined();
      expect(context.callbackWaitsForEmptyEventLoop).toBeUndefined();
    });

    it("should leave the answer to a handler that hides its callback parameter", async () => {
      const legacy = (event, context, callback) =>
        setImmediate(() => callback(null, { statusCode: 200 }));

      const { res } = await invoke((...args) => legacy(...args));
      expect(res).toEqual({ statusCode: 200 });
    });

    it("should forward the result of an async handler right away", async () => {
      const { err, res, context } = await invoke(
        async (event) => ({
          statusCode: 200,
          body: event,
        }),
        "hello",
      );
      expect(err).toBeNull();
      expect(res).toEqual({ statusCode: 200, body: "hello" });
      expect(context.callbackWaitsForEmptyEventLoop).toBe(false);
    });

    it("should forward the error of an async handler", async () => {
      jest.spyOn(console, "log").mockImplementation(() => {});
      const { err } = await invoke(async () => {
        throw new Error("failed");
      });
      expect(err.message).toEqual("failed");
    });

    it("should report a rejection without a reason as an error", async () => {
      jest.spyOn(console, "log").mockImplementation(() => {});
      // eslint-disable-next-line prefer-promise-reject-errors
      const { err } = await invoke(() => Promise.reject());
      expect(err).toBeInstanceOf(Error);
    });

    it("should not declare a callback parameter", () => {
      expect(injectFailure(async () => {}).length).toBe(0);
    });

    it("should answer with an injected status code", async () => {
      process.env.FAILURE_INJECTION_PARAM = "failureLambdaConfig";
      jest.spyOn(SSMClient.prototype, "send").mockResolvedValue(
        ssmResponse({
          isEnabled: true,
          failureMode: "statuscode",
          rate: 1,
          statusCode: 404,
        }),
      );
      const handler = jest.fn((event, context, callback) => callback(null, {}));

      const { res } = await invoke(handler);
      expect(res).toEqual({ statusCode: 404 });
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("appconfig", () => {
    const handler = async () => ({ statusCode: 200 });
    let server;
    let responses;
    let now;

    beforeEach(async () => {
      responses = [];
      server = http.createServer((req, res) => {
        const [status, body] = responses.shift() || [599, "unexpected"];
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
      await new Promise((resolve) => server.listen(0, resolve));
      process.env.AWS_APPCONFIG_EXTENSION_HTTP_PORT = server.address().port;
      process.env.FAILURE_APPCONFIG_APPLICATION = "app";
      process.env.FAILURE_APPCONFIG_ENVIRONMENT = "env";
      process.env.FAILURE_APPCONFIG_CONFIGURATION = "config";
      now = 1000000;
      jest.spyOn(Date, "now").mockImplementation(() => now);
      jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(async () => {
      delete process.env.AWS_APPCONFIG_EXTENSION_HTTP_PORT;
      delete process.env.FAILURE_APPCONFIG_APPLICATION;
      delete process.env.FAILURE_APPCONFIG_ENVIRONMENT;
      delete process.env.FAILURE_APPCONFIG_CONFIGURATION;
      jest.restoreAllMocks();
      await new Promise((resolve) => server.close(resolve));
    });

    it("should treat an error response like a failed request", async () => {
      const config = {
        isEnabled: true,
        failureMode: "statuscode",
        rate: 1,
        statusCode: 404,
      };
      const error = { Message: "unavailable" };
      responses.push([200, config], [500, error], [500, error]);
      const wrapped = injectFailure(handler);

      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      now += 1000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      now += 10000;
      expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
      expect(console.error).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("AppConfig responded with 500"),
        }),
      );
    });

    it("should disable injection when the configuration isn't found", async () => {
      responses.push(
        [
          200,
          {
            isEnabled: true,
            failureMode: "statuscode",
            rate: 1,
            statusCode: 404,
          },
        ],
        [404, { Message: "not found" }],
      );
      const wrapped = injectFailure(handler);

      expect(await wrapped({}, {})).toEqual({ statusCode: 404 });
      expect(await wrapped({}, {})).toEqual({ statusCode: 200 });
      expect(console.error).not.toHaveBeenCalled();
    });
  });

  describe("wrapper", () => {
    afterEach(() => {
      delete process.env.FAILURE_INJECTION_PARAM;
      jest.restoreAllMocks();
    });

    it("should call the handler with the event and context", async () => {
      const handler = jest.fn(async (event, context) => ({
        statusCode: 200,
        body: event.body + context.functionName,
      }));

      const response = await injectFailure(handler)(
        { body: "hello " },
        { functionName: "fn" },
      );

      expect(handler).toHaveBeenCalledWith(
        { body: "hello " },
        { functionName: "fn" },
      );
      expect(response).toEqual({ statusCode: 200, body: "hello fn" });
    });

    it("should inject the failure from the SSM parameter", async () => {
      process.env.FAILURE_INJECTION_PARAM = "failureLambdaConfig";
      jest.spyOn(SSMClient.prototype, "send").mockResolvedValue({
        Parameters: [
          {
            Value: JSON.stringify({
              isEnabled: true,
              failureMode: "statuscode",
              rate: 1,
              statusCode: 404,
            }),
          },
        ],
      });
      const handler = jest.fn();

      const response = await injectFailure(handler)({}, {});

      expect(handler).not.toHaveBeenCalled();
      expect(response).toEqual({ statusCode: 404 });
    });
  });
  describe("latency", () => {
    it("should inject an latency", async () => {
      const logSpy = jest.spyOn(console, "log");
      const config = {
        isEnabled: false,
        failureMode: "latency",
        rate: 1,
        minLatency: 600,
        maxLatency: 600,
      };

      const start = Date.now();
      const wrapped = injectFailureInternal(remoteCallingLambda, config);
      const response = await wrapped();
      expect(response.statusCode).toEqual(200);
      const originalLatency = Date.now() - start;
      console.log("original latency " + originalLatency);

      config.isEnabled = true;
      const start2 = Date.now();
      const response2 = await wrapped();
      expect(response2.statusCode).toEqual(200);
      const newLatency = Date.now() - start2;
      console.log("new latency " + newLatency);
      expect(newLatency).toBeGreaterThan(600);
      expect(newLatency).toBeGreaterThan(originalLatency + 200);

      expect(logSpy).toHaveBeenCalledWith("Injecting 600 ms latency.");
    });
  });
  describe("exception", () => {
    it("should inject an exception", async () => {
      const logSpy = jest.spyOn(console, "log");
      const config = {
        isEnabled: true,
        failureMode: "exception",
        rate: 1,
        exceptionMsg: "Test exception!!!",
      };

      const wrapped = injectFailureInternal(remoteCallingLambda, config);
      await expect(wrapped).rejects.toThrow("Test exception!!!");
      expect(logSpy).toHaveBeenCalledWith(
        "Injecting exception message: Test exception!!!",
      );
    });
  });
  describe("statuscode", () => {
    it("should inject an exception", async () => {
      const logSpy = jest.spyOn(console, "log");
      const config = {
        isEnabled: true,
        failureMode: "statuscode",
        rate: 1,
        statusCode: 404,
      };

      const wrapped = injectFailureInternal(remoteCallingLambda, config);

      expect(await wrapped()).toEqual({ statusCode: 404 });
      expect(logSpy).toHaveBeenCalledWith("Injecting status code: 404");
    });
  });
  describe("denylist", () => {
    it("should block traffic", async () => {
      const logSpy = jest.spyOn(console, "log");
      const config = {
        isEnabled: true,
        failureMode: "denylist",
        rate: 1,
        denylist: [".*"],
      };

      const wrapped = injectFailureInternal(remoteCallingLambda, config);
      await expect(wrapped).rejects.toThrow(
        "request to https://raw.githubusercontent.com/steadybit/failure-lambda/main/package.json failed, reason: socket hang up",
      );
      expect(logSpy).toHaveBeenCalledWith(
        "Intercepted network connection to raw.githubusercontent.com",
      );

      config.isEnabled = false;
      const response = await wrapped();
      expect(response.statusCode).toEqual(200);
      expect(response.body).toEqual("@steadybit/failure-lambda");
    });

    it("should only block traffic on invocations hit by the rate", async () => {
      const config = {
        isEnabled: true,
        failureMode: "denylist",
        rate: 0.5,
        denylist: [".*"],
      };
      jest
        .spyOn(Math, "random")
        .mockReturnValueOnce(0.1)
        .mockReturnValueOnce(0.9);

      try {
        const wrapped = injectFailureInternal(remoteCallingLambda, config);
        await expect(wrapped()).rejects.toThrow("socket hang up");
        const response = await wrapped();
        expect(response.body).toEqual("@steadybit/failure-lambda");
      } finally {
        jest.restoreAllMocks();
      }
    });

    it("should lift the block when the denylist is emptied", async () => {
      const config = {
        isEnabled: true,
        failureMode: "denylist",
        rate: 1,
        denylist: [".*"],
      };
      const wrapped = injectFailureInternal(remoteCallingLambda, config);
      await expect(wrapped()).rejects.toThrow("socket hang up");

      config.denylist = [];
      const response = await wrapped();
      expect(response.body).toEqual("@steadybit/failure-lambda");
    });

    it("should fetch the config of each invocation unblocked", async () => {
      const originalConnect = net.connect;
      const blockedDuringFetch = [];
      process.env.FAILURE_INJECTION_PARAM = "failureLambdaConfig";
      process.env.FAILURE_INJECTION_CACHE_TTL_MS = "0";
      jest.spyOn(SSMClient.prototype, "send").mockImplementation(async () => {
        blockedDuringFetch.push(net.connect !== originalConnect);
        return {
          Parameters: [
            {
              Value: JSON.stringify({
                isEnabled: true,
                failureMode: "denylist",
                rate: 1,
                denylist: [".*"],
              }),
            },
          ],
        };
      });

      try {
        const wrapped = injectFailure(remoteCallingLambda);
        await expect(wrapped()).rejects.toThrow("socket hang up");
        await expect(wrapped()).rejects.toThrow("socket hang up");
        expect(blockedDuringFetch).toEqual([false, false]);
      } finally {
        delete process.env.FAILURE_INJECTION_PARAM;
        delete process.env.FAILURE_INJECTION_CACHE_TTL_MS;
        jest.restoreAllMocks();
        await injectFailureInternal(async () => {}, { isEnabled: false })();
      }
    });
  });
});
