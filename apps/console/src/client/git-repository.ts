import { callApi } from "./api.ts";

/**
 * The new-application page's Configure step for a repository read through a connected provider
 * (spec 06 6.1, 32.27a): the branch list and the detected app folders for the build path picker.
 * Used when a repository is picked from the list, and when a pasted address turns out to be a
 * private repository a connected provider sees.
 */

export function syncCustomPath(form: HTMLFormElement): void {
  const select = form.querySelector<HTMLSelectElement>("[data-git-build-path]");
  const custom = form.querySelector<HTMLElement>("[data-git-custom-path]");
  if (custom) custom.hidden = select?.value !== "custom";
}

export function setBuildPaths(
  form: HTMLFormElement,
  folders: { path: string; dockerfile: boolean }[],
): void {
  const select = form.querySelector<HTMLSelectElement>("[data-git-build-path]");
  if (!select) return;
  const options = [{ value: "/", label: "/ (repository root)" }];
  for (const folder of folders) {
    if (folder.path === "") continue;
    options.push({
      value: folder.path,
      label: folder.dockerfile ? `${folder.path} (Dockerfile)` : folder.path,
    });
  }
  options.push({ value: "custom", label: "Custom build path" });
  select.replaceChildren(
    ...options.map((item) => {
      const option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      return option;
    }),
  );
  select.value = "/";
  syncCustomPath(form);
}

/**
 * Loads the repository's branches into the Branch field's list and its app folders into the
 * build path picker. Answers that arrive after another repository was chosen are dropped.
 */
export async function loadRepositoryDetails(
  page: HTMLElement,
  form: HTMLFormElement,
  providerId: string,
  repository: string,
): Promise<void> {
  const base = `/git-providers/${encodeURIComponent(providerId)}`;
  const name = encodeURIComponent(repository);
  const [branches, inspected] = await Promise.allSettled([
    callApi<{ branches: { name: string }[] }>("GET", `${base}/branches?repository=${name}`),
    callApi<{ appFolders: { path: string; dockerfile: boolean }[] }>(
      "GET",
      `${base}/inspect?repository=${name}`,
    ),
  ]);
  if (form.dataset.repository !== repository || form.dataset.providerId !== providerId) return;
  const list = page.querySelector<HTMLDataListElement>("[data-git-branches]");
  if (branches.status === "fulfilled" && list) {
    list.replaceChildren(
      ...branches.value.branches.map((item) => {
        const option = document.createElement("option");
        option.value = item.name;
        return option;
      }),
    );
  }
  if (inspected.status === "fulfilled") setBuildPaths(form, inspected.value.appFolders);
}
