"""Deploy Xianpu Studio to the BaoTa host over SSH."""

import argparse
import base64
from datetime import datetime, timezone
import getpass
from http.client import HTTPException, HTTPSConnection
import io
from pathlib import Path
import re
import secrets
import shlex
import socket
import sys
import tarfile

import bcrypt
import paramiko


ROOT = Path(__file__).resolve().parent
DOMAIN = "ukulele.v2kx.com"
REMOTE_ROOT = "/opt/xianpu-ukulele"
RETIRED_DEPLOYMENT_IP = "23.94.255.177"
BUILD_INPUTS = (
    ".dockerignore", "Dockerfile", "requirements-docker.txt",
    "docker-entrypoint.sh", "server.py", "engine", "vendor", "web",
)
ENV_KEYS = {
    "ipaddress": "host", "ssh_host": "host",
    "username": "user", "ssh_user": "user",
    "rootpassword": "password", "ssh_password": "password",
    "ssh port": "port", "ssh_port": "port",
}
ENV_LINE = re.compile(
    r"^\s*(IPAddress|Username|RootPassword|SSH\s+Port|SSH_HOST|SSH_USER|"
    r"SSH_PASSWORD|SSH_PORT)(?:\s*[:=]\s*|\s+)(.*?)\s*$",
    re.IGNORECASE,
)


def ssh_config(path, prompt_password):
    config = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        match = ENV_LINE.fullmatch(line)
        if not match:
            continue
        label, value = match.groups()
        key = ENV_KEYS[" ".join(label.lower().split())]
        if label.lower().startswith("ssh_") and len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        config[key] = value
    if prompt_password:
        config["password"] = getpass.getpass("SSH 密码：")
    for key, label in (("host", "SSH_HOST"), ("user", "SSH_USER"), ("password", "SSH_PASSWORD")):
        if not config.get(key):
            raise ValueError(f"{path.name} 缺少 {label}")
    port = int(config.get("port", "22"))
    if not 1 <= port <= 65535:
        raise ValueError("SSH 端口无效")
    return config["host"], port, config["user"], config["password"]


def run_remote(client, action, *arguments):
    command = "bash -s -- " + shlex.join([action, *arguments]) + " 2>&1"
    stdin, stdout, _ = client.exec_command(command, timeout=60 * 60)
    stdin.channel.sendall((ROOT / "deploy" / "remote.sh").read_text(encoding="utf-8").encode("utf-8"))
    stdin.channel.shutdown_write()
    for line in stdout:
        print(line.rstrip(), flush=True)
    status = stdout.channel.recv_exit_status()
    if status:
        raise ValueError(f"服务器步骤 {action} 退出，状态码 {status}")


def build_archive():
    def include(entry):
        path = Path(entry.name)
        if not (entry.isfile() or entry.isdir()):
            return None
        if "__pycache__" in path.parts or path.suffix in {".pyc", ".pyo"}:
            return None
        if entry.name != ".dockerignore" and any(part.startswith(".") for part in path.parts):
            return None
        return entry

    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        for name in BUILD_INPUTS:
            tar.add(ROOT / name, arcname=name, filter=include)
    archive.seek(0)
    return archive


def verify_site(password=None, user="ukulele"):
    headers = {}
    if password is not None:
        token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {token}"
    connection = HTTPSConnection(DOMAIN, timeout=15)
    try:
        connection.request("GET", "/healthz", headers=headers)
        response = connection.getresponse()
        if password is None:
            challenge = response.getheader("WWW-Authenticate", "")
            if response.status != 401 or not challenge.lower().startswith("basic "):
                raise ValueError(f"网站登录保护检查失败，HTTPS 返回 {response.status}")
            print("HTTPS 证书有效，未登录请求收到 401")
        else:
            if response.status != 200 or b'"ok"' not in response.read(4096):
                raise ValueError(f"网站登录或健康检查失败，HTTPS 返回 {response.status}")
            print("网站密码验证通过，HTTPS /healthz 返回 200")
    finally:
        connection.close()


def upload(client, path, file):
    with client.open_sftp() as sftp:
        sftp.putfo(file, path)


def addresses(host, port):
    return {entry[4][0] for entry in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)}


def main():
    parser = argparse.ArgumentParser(description="弦谱工作室服务器部署")
    parser.add_argument("action", choices=["preflight", "check", "deploy", "rollback", "site-password"])
    parser.add_argument("--env", type=Path, default=ROOT / ".env")
    parser.add_argument("--prompt-ssh-password", action="store_true")
    parser.add_argument("--prompt-site-password", action="store_true",
                        help="输入现有网站密码并通过 HTTPS 验证")
    parser.add_argument("--site-user", default="ukulele")
    parser.add_argument("--base-image", help="部署时覆盖 Dockerfile 的 Python 基础镜像")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+", args.site_user):
        parser.error("网站用户名只接受字母、数字、点、下划线和连字符")
    if args.action == "preflight" and args.prompt_site_password:
        parser.error("preflight 只检查服务器资源，无需输入网站密码")
    if args.action == "site-password" and args.prompt_site_password:
        parser.error("site-password 会自动提示输入新密码")
    if args.base_image and args.action != "deploy":
        parser.error("--base-image 仅用于 deploy")

    try:
        host, port, user, password = ssh_config(args.env, args.prompt_ssh_password)
        if RETIRED_DEPLOYMENT_IP in addresses(host, port):
            raise ValueError("这台服务器已从部署目标中排除。请在 .env 配置新服务器并运行 preflight。")
        if args.action != "preflight" and RETIRED_DEPLOYMENT_IP in addresses(DOMAIN, 443):
            raise ValueError(f"{DOMAIN} 仍解析到旧服务器。请先对新服务器运行 preflight。")
        site_password = None
        if args.prompt_site_password:
            site_password = getpass.getpass("当前网站密码：")
        elif args.action == "site-password":
            site_password = getpass.getpass("新的网站密码：")
            if site_password != getpass.getpass("再次输入新密码："):
                raise ValueError("两次输入的网站密码不同")
            size = len(site_password.encode("utf-8"))
            if not 1 <= size <= 72 or any(ord(char) < 32 for char in site_password):
                raise ValueError("网站密码需要 1–72 个 UTF-8 字节，且不能包含控制字符")

        with paramiko.SSHClient() as client:
            client.load_host_keys(str(Path.home() / ".ssh" / "known_hosts"))
            client.connect(host, port=port, username=user, password=password,
                           allow_agent=False, look_for_keys=False,
                           timeout=15, banner_timeout=15, auth_timeout=15)
            client.get_transport().set_keepalive(20)
            if args.action == "preflight":
                run_remote(client, "preflight")
                return 0
            if args.action in {"deploy", "rollback"}:
                verify_site()
                if site_password is not None:
                    verify_site(site_password, args.site_user)
            if args.action == "deploy":
                release = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3)
                run_remote(client, "stage", release)
                with build_archive() as archive:
                    upload(client, f"{REMOTE_ROOT}/releases/{release}/source.tar.gz", archive)
                run_remote(client, "deploy", release, args.base_image or "")
            elif args.action == "site-password":
                hashed = bcrypt.hashpw(site_password.encode("utf-8"), bcrypt.gensalt(rounds=12))
                entry = args.site_user.encode("ascii") + b":$2y$" + hashed[4:] + b"\n"
                token = secrets.token_hex(12)
                run_remote(client, "stage-password", token)
                try:
                    upload(client, f"{REMOTE_ROOT}/private/{token}", io.BytesIO(entry))
                    run_remote(client, "site-password", token, args.site_user)
                finally:
                    run_remote(client, "discard-password", token)
            else:
                run_remote(client, args.action)

        verify_site()
        if site_password is not None:
            verify_site(site_password, args.site_user)
    except paramiko.AuthenticationException:
        print("SSH 登录失败。请更新 .env 中的密码，或加 --prompt-ssh-password 输入新密码。", file=sys.stderr)
        return 1
    except (OSError, ValueError, HTTPException, paramiko.SSHException) as error:
        print(f"部署流程失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
