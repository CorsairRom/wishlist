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

    // Un 403/404 con cuerpo no es un producto: es una página de error disfrazada. Devolverla hacía
    // que el artículo quedara bautizado «404 page» y que la URL del usuario se reemplazara por la del
    // error. Devolver vacío fuerza el respaldo con el solucionador.
    if (resp.statusCode >= 400) {
        logger.warn(
            { url: targetUrl.toString(), status: resp.statusCode },
            "Store answered with an error status, ignoring the body"
        );
        return {} as Metadata;
    }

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

/**
 * Lee una etiqueta `<meta property="…" content="…">` directamente del HTML. Sirve como último
 * recurso cuando las reglas del scraper no encuentran nada en la página.
 */
const ogContent = (html: string, propiedad: string): string | null => {
    const patron = new RegExp(
        `<meta[^>]+(?:property|name)=["']${propiedad}["'][^>]*content=["']([^"']+)["']`,
        "i"
    );
    const alt = new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${propiedad}["']`,
        "i"
    );
    const encontrado = html.match(patron) || html.match(alt);
    if (!encontrado) {
        return null;
    }
    return encontrado[1].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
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

        // Algunos HTML no traen el bloque de datos que las reglas esperan y el scraper vuelve vacío.
        // En ese caso se leen las etiquetas sociales directamente, que es de donde salen el nombre y
        // la imagen en la mayoría de las tiendas.
        const resuelto = metadata as Record<string, unknown>;
        if (!resuelto.name && !resuelto.title && !resuelto.image) {
            const titulo = ogContent(html, "og:title");
            const imagen = ogContent(html, "og:image") || ogContent(html, "og:image:secure_url");
            if (titulo) {
                resuelto.title = titulo;
            }
            if (imagen) {
                resuelto.image = imagen;
            }
            resuelto.url = data?.solution?.url || targetUrl.toString();
            logger.info(
                { url: targetUrl.toString(), titulo, imagen, via: "og-tags" },
                "Scraper came back empty, used the social tags"
            );
        }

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


/**
 * Parámetros que solo sirven para el seguimiento de la tienda. AliExpress, cuando los recibe, responde
 * con su página de error en vez del producto, así que se quitan antes de consultar y también se
 * guardan fuera del link del artículo.
 */
const PARAMS_DE_SEGUIMIENTO =
    /^(spm|algo_pvid|algo_exp_id|algo_expid|pdp_ext_f|pdp_npi|curPageLogUid|utparam-url|gps-id|scm|scm_id|scm-url|pvid|_t|aff_fcid|aff_fsk|aff_platform|aff_trace_key|tt|sk|shareId|businessType|platform|terminal_id|afSmartRedirect|gatewayAdapt|bizType|spreadType|social_params|spreadCode|invitationCode|fromPage|eval|order|matt_tool|matt_word|pdp_filters|ua|sid|wid|origin|noIndex|tracking_id|position|searchVariation|notification|fbclid|gclid)$/i;

const cleanProductUrl = (targetUrl: URL): URL => {
    const limpia = new URL(targetUrl.toString());
    const sobrantes: string[] = [];
    limpia.searchParams.forEach((_v, k) => {
        if (PARAMS_DE_SEGUIMIENTO.test(k)) {
            sobrantes.push(k);
        }
    });
    sobrantes.forEach((k) => limpia.searchParams.delete(k));
    // el fragmento (#origin=share, #polycard_client=…) tampoco identifica al producto
    limpia.hash = "";
    return limpia;
};

/**
 * Títulos que no son de un producto sino de un muro o de una página de error. Si el nombre que
 * devuelve el scraper calza con alguno, el dato no sirve.
 */
const BOGUS_TITLE =
    /^(4\d\d\b|error\b|access denied|p[aá]gina no encontrada|pardon our interruption|verify your browser|just a moment|attention required|robot check|are you a human)/i;

/** Detecta URLs de página de error, como la que deja AliExpress al bloquear: /s/error/404?status=403 */
const looksLikeErrorUrl = (resolved: string | undefined | null): boolean => {
    if (!resolved) {
        return false;
    }
    try {
        const parsed = new URL(resolved);
        return /\/s\/error\/|\/error\/|status=4\d\d/i.test(parsed.pathname + parsed.search);
    } catch {
        return false;
    }
};

const hasUsableMetadata = (metadata: Metadata) => {
    const { name, title, image } = metadata as Metadata & { name?: string | null };

    // Muchos sitios devuelven 200 con una página de bloqueo en vez del producto. Si el título es de
    // error o la URL resuelta apunta a una página de error, no hay nada usable aunque haya imagen.
    if (looksLikeErrorUrl((metadata as Record<string, unknown>).url as string | undefined)) {
        return false;
    }
    const etiqueta = (name || title || "").toString().trim();
    if (etiqueta && BOGUS_TITLE.test(etiqueta)) {
        return false;
    }

    return Boolean(name || title || image);
};

/**
 * Los links compartidos desde la app de AliExpress llevan el precio en la propia URL:
 * `pdp_npi=6@dis!CLP!9503!7000!...`, donde el primero es el precio de lista y el segundo el vigente.
 * Sirve cuando la tienda entrega una página vacía incluso al navegador, porque el dato viene en el
 * link que la persona copió, no en la página.
 */
const priceFromShareUrl = (targetUrl: URL): { price: string; currency: string } | null => {
    let decoded = targetUrl.toString();
    try {
        decoded = decodeURIComponent(decoded);
    } catch {
        // si no se puede decodificar se intenta con la cadena tal cual
    }

    const match = decoded.match(/!([A-Z]{3})!(\d{1,9}(?:\.\d+)?)!(\d{1,9}(?:\.\d+)?)/);
    if (!match) {
        return null;
    }
    return { currency: match[1], price: match[3] };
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
        // se consulta sin los parámetros de seguimiento: con ellos la tienda devuelve su página de error
        const consultaUrl = cleanProductUrl(targetUrl);

        let metadata: Metadata;
        try {
            metadata = await goShopping(consultaUrl, locales);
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
            const solved = await fetchThroughSolver(consultaUrl);
            if (solved && !isCaptchaResponse(solved) && hasUsableMetadata(solved)) {
                metadata = solved;
            }
        }

        // último recurso para el precio: el link compartido lo trae en sus parámetros
        if (!(metadata as Record<string, unknown>).price) {
            const sharePrice = priceFromShareUrl(targetUrl);
            if (sharePrice) {
                (metadata as Record<string, unknown>).price = sharePrice.price;
                (metadata as Record<string, unknown>).currency = sharePrice.currency;
                logger.info(
                    { url: targetUrl.toString(), price: sharePrice.price },
                    "Price taken from the share URL"
                );
            }
        }

        logger.info(
            {
                name: (metadata as Record<string, unknown>).name,
                title: (metadata as Record<string, unknown>).title,
                image: (metadata as Record<string, unknown>).image,
                url: (metadata as Record<string, unknown>).url,
                precio: (metadata as Record<string, unknown>).price
            },
            "Metadata lista para responder"
        );

        if (isCaptchaResponse(metadata)) {
            error(424, $t("errors.product-information-not-available"));
        }

        if (!hasUsableMetadata(metadata)) {
            error(424, $t("errors.product-information-not-available"));
        }

        // el link que se guarda va sin seguimiento, pero conservando la ruta que resolvió la tienda
        const urlFinal = metadata.url && !looksLikeErrorUrl(metadata.url) ? metadata.url : consultaUrl.toString();
        try {
            metadata.url = cleanProductUrl(new URL(urlFinal)).toString();
        } catch {
            metadata.url = consultaUrl.toString();
        }

        return new Response(JSON.stringify(metadata));
    } else {
        error(400, $t("errors.must-specify-url-in-query-parameters"));
    }
};
