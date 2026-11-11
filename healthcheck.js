function isHealthy(StatusCode){
    if(StatusCode >= 200 && StatusCode < 300){
        return true;
    }

    return false;
}

console.log(isHealthy(200));
console.log(isHealthy(404));
console.log(isHealthy(503));



