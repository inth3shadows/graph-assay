# app/use.py
import beta.client
from beta.client import Client


def local():
    c = Client()
    c.fetch()


def annotated(c: Client):
    c.fetch()


def module_attribute():
    c = beta.client.Client()
    c.fetch()
