import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";

import { gotScraping } from "got-scraping";
import metascraper, { type Metadata } from "metascraper";
import metascraperTitle from "metascraper-title";
import metascraperImage from "metascraper-image";
import shopping from "$lib/server/shopping";
import { parseAcceptLanguageHeader } from "$lib/i18n";
import { getFormatter } from "$lib/server/i18n";
import { requireLoginOrError } from "$lib/server/auth";
import { logger } from "$lib/server/logger";
import { env } from "$env/dynamic/private";
import { getSafeUrl } from "$lib/server/safeurl";

const scraper = metascraper([shopping(), metascraperTitle(), metascraperImage()]);

const determineProxy = (url: URL) => {
    if (url.protocol === "http:") {
        return env.http_proxy || env.HTTP_PROXY;
    } else if (url.protocol === "https:") {
        return env.https_proxy || env.HTTPS_PROXY;
    }
};

const goShopping = async (targetUrl: URL, locales: string[]) => {
    const resp = await gotScraping({
        url: targetUrl,
        proxyUrl: determineProxy(targetUrl),
        headerGeneratorOptions: {
            devices: ["desktop"],
            locales
        },
        hooks: {
            beforeRedirect: [
                async (options) => {
                    if (options.url) {
                        const safeUrl = await getSafeUrl(options.url);
                        if (safeUrl === null) {
                            throw new Error("The resolved IP of the domain is reserved");
                        }
                        options.url = safeUrl;
                    }
                }
            ]
        }
    });
    const metadata = await scraper({ html: resp.body, url: resp.url });
    logger.debug(
        { url: targetUrl.toString(), resolvedUrl: resp.url, status: resp.statusCode, bodyLength: resp.body?.length },
        "Scraped product URL"
    );
    return metadata;
};

const isCaptchaResponse = (metadata: Metadata) => {
    return metadata.image && metadata.image.toLocaleLowerCase().indexOf("captcha") >= 0;
};

/**
 * Respaldo con solucionador anti-bot (Byparr o FlareSolverr).
 *
 * Sitios como AliExpress arman el precio con JavaScript y bloquean a quien pide la página sin
 * ejecutarlo. Cuando el pedido directo no trae datos usables, se reintenta a través de un
 * solucionador: él abre la página en un navegador de verdad y devuelve el HTML ya resuelto, que se
 * parsea con las mismas reglas de siempre.
 *
 * Se activa solo si existe BYPARR_URL o FLARESOLVERR_URL en el entorno, así que sin solucionador
 * nada cambia.
 */
const solverEndpoint = (): string | null => {
    const base = env.byparr_url || env.BYPARR_URL || env.flaresolverr_url || env.FLARESOLVERR_URL;
    if (!base) {
        return null;
    }
    return base.replace(/\/+$/, "") + "/v1";
};

const fetchThroughSolver = async (targetUrl: URL): Promise<Metadata | null> => {
    const endpoint = solverEndpoint();
    if (!endpoint) {
        return null;
    }

    try {
        const resp = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                cmd: "request.get",
                url: targetUrl.toString(),
                maxTimeout: 60000
            }),
            signal: AbortSignal.timeout(90000)
        });

        if (!resp.ok) {
            logger.warn({ status: resp.status, url: targetUrl.toString() }, "Solver rejected the request");
            return null;
        }

        const data = await resp.json();
        const html = data?.solution?.response;
        if (typeof html !== "string" || html.length === 0) {
            logger.warn({ message: data?.message, url: targetUrl.toString() }, "Solver returned no HTML");
            return null;
        }

        const metadata = await scraper({ html, url: data?.solution?.url || targetUrl.toString() });
        logger.info(
            { url: targetUrl.toString(), via: "solver", bodyLength: html.length },
            "Scraped product URL through solver"
        );
        return metadata;
    } catch (e) {
        logger.warn({ err: e, url: targetUrl.toString() }, "Solver request failed");
        return null;
    }
};

const hasUsableMetadata = (metadata: Metadata) => {
    const { name, title, image } = metadata as Metadata & { name?: string | null };
    return Boolean(name || title || image);
};

const getUrlOrError = async (url: string) => {
    const $t = await getFormatter();
    const safeUrl = await getSafeUrl(url);
    if (safeUrl === null) {
        error(400, $t("errors.valid-url-not-provided"));
    }
    return safeUrl;
};

export const GET: RequestHandler = async ({ request, url }) => {
    await requireLoginOrError();
    const $t = await getFormatter();
    const encodedUrl = url.searchParams.get("url");
    const acceptLanguage = request.headers?.get("accept-language");
    const locales = parseAcceptLanguageHeader(acceptLanguage);

    if (encodedUrl) {
        const targetUrl = await getUrlOrError(decodeURI(encodedUrl));

        let metadata: Metadata;
        try {
            metadata = await goShopping(targetUrl, locales);
            if (isCaptchaResponse(metadata) && metadata.url) {
                // retry with the resolved URL
                metadata = await getUrlOrError(metadata.url).then((url) => goShopping(url, locales));
            }
        } catch (e) {
            logger.warn({ err: e, url: targetUrl.toString() }, "Direct product fetch failed, will try the solver");
            metadata = {} as Metadata;
        }

        // si el pedido directo no sirvió, se reintenta con el solucionador (si está configurado)
        if (isCaptchaResponse(metadata) || !hasUsableMetadata(metadata)) {
            const solved = await fetchThroughSolver(targetUrl);
            if (solved && !isCaptchaResponse(solved) && hasUsableMetadata(solved)) {
                metadata = solved;
            }
        }

        if (isCaptchaResponse(metadata)) {
            error(424, $t("errors.product-information-not-available"));
        }

        if (!hasUsableMetadata(metadata)) {
            error(424, $t("errors.product-information-not-available"));
        }

        if (metadata.url == metadata.image) {
            metadata.url = targetUrl.toString();
        }

        return new Response(JSON.stringify(metadata));
    } else {
        error(400, $t("errors.must-specify-url-in-query-parameters"));
    }
};
