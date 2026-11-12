const express = require("express");
const { checkApi } = require("./monitorChecker.cjs");
// The assertion engine is written in TypeScript (src/contract); Node loads it directly.
const { assertionListSchema, evaluateAssertions } = require("./src/contract/assertions.ts");


const app = express();
const PORT = Number(process.env.PORT ?? 3000);

app.use(express.json());

let monitors = [];
let nextMonitorId = 1;

app.get("/health", (req, res) => {
    res.status(200).json ({
    status: "ok",
    service: "ContractPulse",
    message: "Server is running "
     });
});

app.get("/api/monitors", (req, res) => {
    res.status(200).json({
        count: monitors.length,
        monitors: monitors
    })
});


app.post("/api/monitors/:id/check", async (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
            error: "Invalid monitor ID"
        });
    }

    const monitor = monitors.find(item => item.id === id);

    if (!monitor) {
        return res.status(404).json({
            error: "Monitor not found"
        });
    }

    const result = await checkApi(monitor.url);

    // Evaluate the monitor's assertions against the parsed JSON body.
    if (result.healthy && monitor.assertions.length > 0) {
        const assertionResults = evaluateAssertions(assertionListSchema.parse(monitor.assertions), {
            status: result.statusCode,
            headers: {},
            body: result.data,
            latencyMs: result.latencyMs,
        });
        result.assertionResults = assertionResults;
        result.contractValid = assertionResults.every(a => a.passed);
        result.healthy = result.contractValid;
        if (!result.contractValid) {
            result.error = assertionResults.filter(a => !a.passed).map(a => a.message).join("; ");
        }
    }

    return res.status(200).json({
        monitorId: monitor.id,
        monitorName: monitor.name,
        result
    });
});



app.post("/api/monitors", (req, res) => {
    const { name, url, assertions = []} = req.body ?? {}; // fetch the name and url from the request body, if it is undefined, assign an empty object

    if(typeof name !== "string" || name.trim() === ""){ 
        return res.status(400).json({
            error: "A non-empty string 'name' is required"
        });
    }

    if(typeof url !== "string" || url.trim() === ""){
        return res.status(400).json({
            error: "A url is required"
        });
    }

    let parsedUrl;

    try {
        parsedUrl = new URL(url);
    }catch (error){
        return res.status(400).json({
            error: "Invalid URL format"
        });
    }

    if (!["http:", "https:"].includes(parsedUrl.protocol)) {  // Check if the protocol is either HTTP or HTTPS
        return res.status(400).json({
            error: "Only HTTP and HTTPS URLs are supported"
        });
    }


    const allowedOperators = ["exists", "type", "equals"];
    const allowedTypes = ["string", "number", "boolean", "object"];

    if (!Array.isArray(assertions) || assertions.length > 20) { //if assertions is not an array or if it has more than 20 rules, return a 400 error with a message indicating that assertions must be an array with at most 20 rules
        return res.status(400).json({
            error: "Assertions must be an array with at most 20 rules"
        });
    }

    const normalizedAssertions = [];

    for (const assertion of assertions) { // grabs each assertion from the assertions array and checks if it is a valid object with a valid property path, operator, and expected value. If any of these checks fail, it returns a 400 error with an appropriate message. If all checks pass, it normalizes the assertion and adds it to the normalizedAssertions array.
        if (
            assertion === null ||
            typeof assertion !== "object" ||
            Array.isArray(assertion)
        ) {
            return res.status(400).json({
                error: "Each assertion must be an object"
            });
        }

        const { path, operator, expected } = assertion; //extracts the path, operator, and expected value from the assertion object and store them in separate variables. This allows the code to easily access these values for validation and normalization.

        const validPath =
            typeof path === "string" &&
            path.split(".").every(part =>
                /^[A-Za-z][A-Za-z0-9_-]*$/.test(part) &&  //.test(part) checks if each part of the path matches the regular expression /^[A-Za-z][A-Za-z0-9_-]*$/, which means that it must start with a letter and can contain letters, numbers, underscores, or hyphens. This ensures that the property path is valid and does not contain any invalid characters.
                !["constructor", "prototype", "__proto__"].includes(part)
            );

        if (!validPath) {
            return res.status(400).json({
                error: "Each assertion must have a valid property path"
            });
        }

        if (!allowedOperators.includes(operator)) {
            return res.status(400).json({
                error: "Unsupported assertion operator"
            });
        }

        if (operator === "type" && !allowedTypes.includes(expected)) {
            return res.status(400).json({
                error: "Unsupported expected data type"
            });
        }

        if (
            operator === "equals" &&
            expected !== null &&
            !["string", "number", "boolean"].includes(typeof expected)
        ) {
            return res.status(400).json({
                error: "Equality assertions support scalar values and null"
            });
        }

        if (operator === "exists") {
            normalizedAssertions.push({ path, operator });
        } else {
            normalizedAssertions.push({ path, operator, expected });
        }
    }


    const monitor = {
        id : nextMonitorId++,
        name : name.trim(),
        url : parsedUrl.toString(),
        assertions: normalizedAssertions,
        enabled : true,
        CreatedAt : new Date().toISOString() 
    }

    monitors.push(monitor);

    return res.status(201).json({
        message: "Monitor created successfully",
        monitor: monitor
    });



});



app.listen(PORT, "127.0.0.1", () => {
    console.log(`ContractPulse running at http://localhost:${PORT}`);
});
