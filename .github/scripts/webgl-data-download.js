// Unity consumes this response as one data file. Bound and retry the HTTP transfers underneath it.
window.zanthalarFetchData = async function (url, options) {
    const chunkSize = 2 * 1024 * 1024;
    const concurrency = 4;

    async function readRange(start, end, expected) {
        for (let attempt = 0; ; attempt++) {
            const headers = new Headers(options.headers);
            headers.set("Range", "bytes=" + start + "-" + end);
            if (expected) headers.set("If-Range", expected.etag);
            const timeout = AbortSignal.timeout(120000);
            const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
            try {
                const response = await fetch(url, { ...options, headers, cache: "no-store", signal });
                if (!expected && response.status === 200) return { response };

                const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
                const fileLength = range && Number(range[3]);
                const etag = response.headers.get("ETag");
                if (response.status !== 206 || !range || !etag || etag.startsWith("W/") ||
                    response.headers.get("Content-Encoding") || Number(range[1]) !== start ||
                    Number(range[2]) !== Math.min(end, fileLength - 1) ||
                    !Number.isSafeInteger(fileLength) || fileLength <= start ||
                    (expected && (fileLength !== expected.fileLength || etag !== expected.etag))) {
                    await response.body?.cancel();
                    throw new Error("Unexpected WebGL data range for byte " + start);
                }

                const bytes = new Uint8Array(await response.arrayBuffer());
                if (bytes.length !== Number(range[2]) - start + 1) {
                    throw new Error("Incomplete WebGL data range for byte " + start);
                }
                return { bytes, fileLength, etag };
            } catch (error) {
                if (attempt === 3 || options.signal?.aborted) throw error;
                await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
            }
        }
    }

    const first = await readRange(0, chunkSize - 1);
    if (first.response) return first.response;
    let next = first.bytes.length;
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(first.bytes);
        },
        async pull(controller) {
            try {
                const downloads = [];
                while (downloads.length < concurrency && next < first.fileLength) {
                    downloads.push(readRange(next, next + chunkSize - 1, first));
                    next += chunkSize;
                }
                for (const chunk of await Promise.all(downloads)) controller.enqueue(chunk.bytes);
                if (next >= first.fileLength) controller.close();
            } catch (error) {
                controller.error(error);
            }
        },
    });
    return new Response(stream, {
        headers: {
            "Content-Length": String(first.fileLength),
            "Content-Type": "application/octet-stream",
        },
    });
};
