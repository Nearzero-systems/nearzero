/**
 * The identity providers the setup page knows by name (spec 49.4): what each calls the values
 * Nearzero gives and takes, so nobody has to translate. The connection itself is plain OpenID
 * Connect or SAML; anything else goes under "Another provider".
 */

export interface SsoProvider {
  key: string;
  /** In the list, and the word on the sign-in button unless changed. */
  name: string;
  oidc: { where: string; issuer: string; hint: string } | null;
  saml: { where: string; hint: string };
}

export const SSO_PROVIDERS: readonly SsoProvider[] = [
  {
    key: "okta",
    name: "Okta",
    oidc: {
      where:
        "In the Okta admin console, open Applications, choose Create App Integration, then OIDC and Web Application. Paste the redirect address under Sign-in redirect URIs.",
      issuer: "https://example.okta.com",
      hint: "Your Okta address, like https://example.okta.com. The client ID and secret are on the app's General tab.",
    },
    saml: {
      where:
        "In the Okta admin console, open Applications, choose Create App Integration, then SAML 2.0. The answer address goes under Single sign-on URL, the entity ID under Audience URI. Set Name ID format to EmailAddress.",
      hint: "On the app's Sign On tab, open the metadata address and copy everything on that page.",
    },
  },
  {
    key: "entra",
    name: "Microsoft",
    oidc: {
      where:
        "In the Microsoft Entra admin center, open App registrations and choose New registration. Under Redirect URI choose Web and paste the redirect address.",
      issuer: "https://login.microsoftonline.com/<tenant ID>/v2.0",
      hint: "https://login.microsoftonline.com/, then your Directory (tenant) ID, then /v2.0. The client ID is the Application (client) ID; make the secret under Certificates & secrets and copy its Value.",
    },
    saml: {
      where:
        "In the Microsoft Entra admin center, open Enterprise applications, make your own application and choose SAML under Single sign-on. The entity ID goes under Identifier, the answer address under Reply URL.",
      hint: "Under SAML Certificates, download Federation Metadata XML and choose that file here.",
    },
  },
  {
    key: "google",
    name: "Google",
    oidc: {
      where:
        "In the Google Cloud console, open the OAuth clients of a project your company owns and make a client of the type Web application. Paste the redirect address under Authorized redirect URIs.",
      issuer: "https://accounts.google.com",
      hint: "Always https://accounts.google.com. Only accounts of your Google Workspace domains get in.",
    },
    saml: {
      where:
        "In the Google Admin console, open Apps, then Web and mobile apps, and add a custom SAML app. The answer address goes under ACS URL, the entity ID under Entity ID. Choose EMAIL as the Name ID format.",
      hint: "Google offers Download metadata while you add the app. Choose that file here.",
    },
  },
  {
    key: "other",
    name: "",
    oidc: {
      where:
        "Make a web application (a confidential client) with the authorization code flow at your provider, and paste the redirect address there.",
      issuer: "https://login.example.com",
      hint: "The address your provider calls issuer. Its settings are read from /.well-known/openid-configuration under it.",
    },
    saml: {
      where:
        "Make a SAML 2.0 application at your provider. It wants the answer address (ACS URL) and the entity ID, or both at once from the metadata address. Send the email address as the Name ID.",
      hint: "Paste your provider's metadata XML, or choose the file.",
    },
  },
];

/** Which entry of the list a saved connection belongs to, by its address. */
export function providerOf(connection: {
  issuer: string | null;
  signInUrl: string | null;
}): SsoProvider["key"] {
  const text = connection.issuer ?? connection.signInUrl ?? "";
  let host = "";
  try {
    host = new URL(text).hostname;
  } catch {
    return "other";
  }
  if (host.endsWith(".okta.com") || host.endsWith(".oktapreview.com")) return "okta";
  if (host === "login.microsoftonline.com" || host === "sts.windows.net") return "entra";
  if (host === "accounts.google.com") return "google";
  return "other";
}

/** "example.com, example.org" as a list: commas, spaces and new lines all separate. */
export function readDomainList(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
