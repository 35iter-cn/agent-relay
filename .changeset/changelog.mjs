const changelogFunctions = {
  getReleaseLine(changeset) {
    const [firstLine, ...rest] = changeset.summary.split("\n").map((line) => line.trimEnd());
    return rest.length
      ? `- ${firstLine}\n${rest.map((line) => `  ${line}`).join("\n")}`
      : `- ${firstLine}`;
  },
  getDependencyReleaseLine() {
    return "";
  },
};

export default changelogFunctions;
