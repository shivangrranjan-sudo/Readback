const express = require("express");
const { checkApi} = require("./monitorChecker");


const app = express();
const PORT =  3000;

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

    return res.status(200).json({
        monitorId: monitor.id,
        monitorName: monitor.name,
        result
    });
});



app.post("/api/monitors", (req, res) => {
    const { name, url} = req.body ?? {}; // fetch the name and url from the request body, if it is undefined, assign an empty object

    if(typeof name !== "string" || name.trim() === ""){ 
        res.status(400).json({
            error: "A non-empty string 'name' is required"
        });
    }

    if(typeof url !== "string" || url.trim() === ""){
        res.status(400).json({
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

    const monitor = {
        id : nextMonitorId++,
        name : name.trim(),
        url : parsedUrl.toString(),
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
