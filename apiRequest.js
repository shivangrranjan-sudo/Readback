function isHealthy(statusCode){
    return statusCode >= 200 && statusCode < 300;
}

function isValidData(data){
    if(!("id" in data) || !("title" in data) || typeof data.id !== "number" || typeof data.title !== "string"){
        return false;
    }

    return true;
}

console.log(isValidData({id: 1, title: "Test"}));

console.log(isValidData({id:"1", title: "Test"}));

console.log(isValidData({id: 1}));



async function checkApi(){
    const url = "https://jsonplaceholder.typicode.com/todos/1";

    const controller = new AbortController();
    const timeoutMs = 5000; 

    let timedOut = false;

    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);

    let statusCode = null;
    let httpHealthy = false;

    try{
        const response = await fetch(url, {
            signal: controller.signal
        });

        statusCode = response.status;
        httpHealthy = isHealthy(response.status);

        if(!httpHealthy){
            return{
                url,
                statusCode,
                httpHealthy,
                contractValid: null,
                healthy: false,
                data: null,
                error: `HTTP request failed with status ${statusCode}`
            }
        }

        
        const data = await response.json();

        const contractValid = isValidData(data);
        const healthy = isHealthy(response.status) && contractValid;

        return{
            url,
            statusCode,
            httpHealthy,
            contractValid,
            healthy,
            data,
            error: null
        };

     }catch(error){
        return{
            url, 
            statusCode,
            httpHealthy,
            contractValid: null,
            healthy: false,
            data:null,
            error: timedOut ? `Request timed out after ${timeoutMs} ms` : error.message  //condtion ? iftrue : iffalse
        };
    }
    finally {
        clearTimeout(timeoutId); // to prevent memory leaks and ensure the timeout is cleared after the request completes or fails
    }
}

async function main(){
    const result = await checkApi();
    console.log("Final check result:", result);
}

main();