function isHealthy(statusCode){
    return statusCode >= 200 && statusCode < 300;
}

async function checkApi(url, timeoutMs = 5000){
    const controller = new AbortController();
    let timedOut = false;
    let statusCode = null;
    let httpHealthy = false;

    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();

    const timeoutId = setTimeout(() => {
        timedOut = true,
        controller.abort();
    }, timeoutMs);

    try{
        const response  = await fetch(url, {
            signal: controller.signal,
            redirect: "error"  //means that if the response is a redirect, it will throw an error instead of following the redirect
        });

        statusCode = response.status;
        httpHealthy = isHealthy(response.status);

        if (!httpHealthy) {
            return {
                url,
                statusCode,
                httpHealthy,
                contractValid: null,
                healthy: false,
                latencyMs: Date.now() - startedAt,
                checkedAt,
                data: null,
                error: `HTTP request failed with status ${statusCode}`
            };
        }

        const contentType = response.headers.get("content-type") || "";

        const normalizedType = contentType.toLowerCase();

        if (!normalizedType.includes("application/json") && !normalizedType.includes("+json"))
        {
            return{
                url,
                statusCode,
                httpHealthy,
                contractValid: null,
                healthy: false,
                latencyMs: Date.now() - startedAt,
                checkedAt,
                data: null,
                error: `Expected JSON but received ${contentType || "an unknown content type"}`
            };
        }

        const data = await response.json();

         return {
            url,
            statusCode,
            httpHealthy,
            contractValid: null,
            healthy: true,
            latencyMs: Date.now() - startedAt,
            checkedAt,
            data,
            error: null
        };

    } catch (error) {
        return {
            url,
            statusCode,
            httpHealthy,
            contractValid: null,
            healthy: false,
            latencyMs: Date.now() - startedAt,
            checkedAt,
            data: null,
            error: timedOut
                ? `Request timed out after ${timeoutMs} ms`
                : error.message
        };

    } finally {
        clearTimeout(timeoutId);
    }
}

module.exports = { checkApi };