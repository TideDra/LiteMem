# 安装 DSH 插件

[English](setup.md) · [快速开始](../README.zh-CN.md#dsh-快速开始)

先启动一次 DSH，生成 profile。按快速开始配置 Embedding 并启动 LiteMem。打开另一个终端，将主动记忆插件安装到 DSH Web profile。

```sh
npx github:TideDra/LiteMem setup
```

重启 DSH 后插件生效。需要网页管理器或希望选择其他 profile 时，可指定该 profile 的 `package.json` 所在目录。

```sh
npx github:TideDra/LiteMem setup --profile "$HOME/.dsh/profiles/web" --with-manager
```

## 安装内容

- 默认使用 `$DSH_HOME/profiles/web`，未设置时使用 `~/.dsh/profiles/web`。安装前会检查 `package.json` 中的 `dsh.profile.bundles` 是否为数组。
- 插件和共用的 TypeScript 源码按版本保存在 profile 的 `.litemem/` 目录中。清理 npx 缓存后，插件仍可加载。
- 安装命令会在 `node_modules/@local/` 下创建符号链接，添加相应的 `link:` 依赖，并将缺少的插件名追加到启用列表。主动记忆插件名为 `@local/dsh-litemem-memory`，可选的网页管理器名为 `@local/dsh-litemem-manager`。
- 改写清单前，安装命令会将原文件完整备份到 `.litemem/` 并输出路径。重复安装相同版本时，无需改动的清单会原样保留。遇到已有的手动安装时会提示冲突并保留原配置。

## 服务检查

安装命令先访问 `LITEMEM_URL`（默认 `http://127.0.0.1:1940`）的 `/v1/health`，再以查询模式把测试文本 `LiteMem setup` 发给 `/v1/embed`。这可能产生一次对向量服务的调用。安装命令不会保存服务密钥或写入记忆。Embedding 参数由启动服务的环境提供。若使用自定义服务地址，请向 DSH 和安装命令提供相同的 `LITEMEM_URL`。

添加 `--json` 可查看 `service.status`。插件安装成功时命令退出码为零，即使服务检查仍有警告。

| 状态 | 含义 |
| --- | --- |
| `ready` | 已生成查询向量，报告包含模型名和向量维度。 |
| `unavailable` | 请检查服务是否已启动，以及服务地址是否正确。 |
| `disabled` | 请启用 Embedding 并重启服务。 |
| `embedding_failed` | 请检查服务进程使用的模型、向量服务地址、凭据和超时配置。 |

## 回退

先停止 DSH。若安装后未修改其他配置，可以直接用备份恢复 `package.json`。若已有其他修改，请只从备份中恢复 `dependencies` 和 `dsh.profile.bundles` 的相关条目。仅移除本次安装在 `node_modules/@local/` 创建的符号链接。若要恢复先前版本，请将链接指向备份清单中原来的 `link:` 路径，然后重启 DSH。只要还有 profile 链接或备份依赖 `.litemem/` 中的旧版本，就应保留这些文件。
