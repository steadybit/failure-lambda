"use strict";

const injectFailure = require("./failure");
const injectFailureInternal = injectFailure.injectFailureInternal;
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

describe("failure", () => {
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
        jest.restoreAllMocks();
        await injectFailureInternal(async () => {}, { isEnabled: false })();
      }
    });
  });
});
